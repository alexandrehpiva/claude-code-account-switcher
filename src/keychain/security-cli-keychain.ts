import { joinChunks, MAX_PARTS, partName, splitSecret } from "./chunking.js";
import { KeychainError } from "./errors.js";
import type { KeychainWithModificationTime } from "./port.js";
import { nodeProcessRunner, type ProcessRunner } from "./process-runner.js";

export const SECURITY_BINARY = "/usr/bin/security";
/** Exit code of `security` when the item does not exist (errSecItemNotFound). */
const EXIT_ITEM_NOT_FOUND = 44;
const MODIFICATION_ATTRIBUTE = '"mdat"<timedate>=';
/** Longest line `security -i` accepts with some margin (the observed cutoff is near 4 KB). */
export const SECURITY_STDIN_LINE_LIMIT = 3900;
/** Prefixes of cca's own items, which are stored in parts. Any other service (the Claude Code slot) is a single item. */
export const OWN_SERVICE_PREFIXES = ["claude-accounts.", "cca-contract-test-"] as const;
/** Claude Code's overflow format (its own sectioned layout), which cca cannot reproduce. */
export const CLAUDE_OVERFLOW_SUFFIX = "-overflow-a";

export function isOwnService(service: string): boolean {
  return OWN_SERVICE_PREFIXES.some((prefix) => service.startsWith(prefix));
}

/** Names placed between quotes on the `security -i` stdin must not contain quotes, backslashes or control characters. */
function assertSafeName(label: string, value: string): void {
  if (value.length === 0) {
    throw new KeychainError(`${label} is empty`);
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '"' || character === "\\" || code < 0x20 || code === 0x7f) {
      throw new KeychainError(`${label} contains a disallowed character`);
    }
  }
}

function stdinLine(account: string, service: string, hex: string): string {
  return `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
}

function toHex(text: string): string {
  return Buffer.from(text, "utf8").toString("hex");
}

/**
 * Real backend: `/usr/bin/security`. Rules:
 * - cca items: written only through `security -i` reading the command from stdin, in parts (the secret never goes in argv);
 * - Claude Code slot item: a single item; above the `security -i` line limit, argv is used, as Claude Code itself does;
 * - reads use `find-generic-password -w`; existence checks and removal use only names in argv;
 * - error messages never include the value read or written.
 * Automated tests never exercise the real code against Claude Code items.
 */
export class SecurityCliKeychain implements KeychainWithModificationTime {
  constructor(private readonly runner: ProcessRunner = nodeProcessRunner) {}

  async read(service: string, account: string): Promise<string | undefined> {
    if (!isOwnService(service)) {
      await this.refuseClaudeOverflow(service, account);
      return this.readSingle(service, account);
    }
    const main = await this.readSingle(service, account);
    if (main === undefined) {
      return undefined;
    }
    const chunks = [main];
    for (let index = 1; index < MAX_PARTS; index += 1) {
      const extra = await this.readSingle(partName(service, index), account);
      if (extra === undefined) {
        break;
      }
      chunks.push(extra);
    }
    return Buffer.from(joinChunks(chunks), "base64").toString("utf8");
  }

  async write(service: string, account: string, secret: string): Promise<void> {
    assertSafeName("service", service);
    assertSafeName("account", account);
    if (isOwnService(service)) {
      await this.writeParts(service, account, secret);
    } else {
      await this.refuseClaudeOverflow(service, account);
      await this.writeSingleItem(service, account, secret);
    }
    // `security -i` can return exit code 0 even when a command failed: reading the item back is the proof.
    const stored = await this.read(service, account);
    if (stored !== secret) {
      throw new KeychainError(`readback of item ${service} does not match what was written`);
    }
  }

  async delete(service: string, account: string): Promise<void> {
    await this.deleteSingle(service, account);
    if (isOwnService(service)) {
      for (let index = 1; index < MAX_PARTS; index += 1) {
        if (!(await this.deleteSingle(partName(service, index), account))) {
          break;
        }
      }
    }
  }

  /** cca items: base64 in small parts, always through `security -i` (the secret never goes in argv). */
  private async writeParts(service: string, account: string, secret: string): Promise<void> {
    // Base64: `find-generic-password -w` returns hexadecimal for any value with a byte outside printable ASCII
    // (observed with a non-ASCII character such as an e-acute); storing ASCII only makes the read come back identical.
    const chunks = splitSecret(Buffer.from(secret, "utf8").toString("base64"));
    const targets = chunks.map((chunk, index) => ({ name: partName(service, index), chunk }));
    // The main item goes last: a reader sees the new parts before the new header.
    for (const target of [...targets.slice(1), ...targets.slice(0, 1)]) {
      await this.addViaStdin(target.name, account, target.chunk);
    }
    for (let index = targets.length; index < MAX_PARTS; index += 1) {
      if (!(await this.deleteSingle(partName(service, index), account))) {
        break;
      }
    }
  }

  /**
   * Claude Code (slot) item: a single item, in the format Claude Code reads. If it fits on the `security -i` line,
   * it goes through stdin. If it does not, it goes in argv, exactly as Claude Code itself does in that case ("the
   * credentials exceed the security -i stdin limit; using argv", seen in Claude Code 2.1.337). argv is visible to
   * processes of the same user while `security` runs (milliseconds); this is the same exposure Claude Code already has.
   */
  private async writeSingleItem(service: string, account: string, secret: string): Promise<void> {
    const hex = toHex(secret);
    if (stdinLine(account, service, hex).length <= SECURITY_STDIN_LINE_LIMIT) {
      await this.addViaStdin(service, account, secret);
      return;
    }
    const result = await this.runner.run(SECURITY_BINARY, [
      "add-generic-password",
      "-U",
      "-a",
      account,
      "-s",
      service,
      "-X",
      hex,
    ]);
    if (result.exitCode !== 0) {
      throw new KeychainError(`failed to write item ${service} to the vault (code ${result.exitCode})`);
    }
  }

  private async addViaStdin(service: string, account: string, chunk: string): Promise<void> {
    const line = stdinLine(account, service, toHex(chunk));
    if (line.length > SECURITY_STDIN_LINE_LIMIT) {
      throw new KeychainError(`chunk too large for security -i on item ${service}`);
    }
    const result = await this.runner.run(SECURITY_BINARY, ["-i"], { input: line });
    if (result.exitCode !== 0) {
      throw new KeychainError(`failed to write item ${service} to the vault (code ${result.exitCode})`);
    }
  }

  private async refuseClaudeOverflow(service: string, account: string): Promise<void> {
    if (await this.exists(service + CLAUDE_OVERFLOW_SUFFIX, account)) {
      throw new KeychainError(
        `item ${service} uses Claude Code's overflow format, which cca cannot read or write; nothing was changed`,
      );
    }
  }

  async exists(service: string, account: string): Promise<boolean> {
    assertSafeName("service", service);
    assertSafeName("account", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return false;
    }
    throw new KeychainError(`failed to query item ${service} in the vault (code ${result.exitCode})`);
  }

  /** Item modification time, read from the attributes (no `-w`, no `-g`: the secret is not requested). */
  async modifiedAt(service: string, account: string): Promise<Date | undefined> {
    assertSafeName("service", service);
    assertSafeName("account", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode !== 0) {
      return undefined;
    }
    return parseModificationDate(result.stdout);
  }

  private async readSingle(service: string, account: string): Promise<string | undefined> {
    assertSafeName("service", service);
    assertSafeName("account", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
      "-w",
    ]);
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return undefined;
    }
    if (result.exitCode !== 0) {
      throw new KeychainError(`failed to read item ${service} from the vault (code ${result.exitCode})`);
    }
    return result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
  }

  /** true = deleted; false = did not exist. */
  private async deleteSingle(service: string, account: string): Promise<boolean> {
    assertSafeName("service", service);
    assertSafeName("account", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "delete-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return false;
    }
    if (result.exitCode !== 0) {
      throw new KeychainError(`failed to remove item ${service} from the vault (code ${result.exitCode})`);
    }
    return true;
  }
}

/** Parses `"mdat"<timedate>=0x... "YYYYMMDDHHMMSSZ\000"` from the attributes output. Format not verified against the real Keychain. */
export function parseModificationDate(attributes: string): Date | undefined {
  const start = attributes.indexOf(MODIFICATION_ATTRIBUTE);
  if (start < 0) {
    return undefined;
  }
  const lineEnd = attributes.indexOf("\n", start);
  const line = attributes.slice(start, lineEnd < 0 ? undefined : lineEnd);
  const quoteStart = line.indexOf('"', MODIFICATION_ATTRIBUTE.length);
  if (quoteStart < 0) {
    return undefined;
  }
  const stamp = line.slice(quoteStart + 1, quoteStart + 15);
  const zone = line.charAt(quoteStart + 15);
  if (stamp.length !== 14 || zone !== "Z" || !isAllDigits(stamp)) {
    return undefined;
  }
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function isAllDigits(text: string): boolean {
  for (const character of text) {
    if (character < "0" || character > "9") {
      return false;
    }
  }
  return true;
}
