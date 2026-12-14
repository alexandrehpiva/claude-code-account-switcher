import { mkdir, readFile, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { KeychainError } from "./errors.js";
import { FileKeychain } from "./file-keychain.js";
import type { KeychainWithModificationTime } from "./port.js";
import { assertReplaceableFile, writePrivateFileAtomic } from "./private-files.js";

const FOLDER_SUFFIX_HEX_LENGTH = 8;
const HEX_DIGITS = "0123456789abcdef";

export interface CredentialsFileKeychainOptions {
  /** The service name of the default login on macOS (`Claude Code-credentials`); it maps to `slotFile`. */
  readonly slotService: string;
  /** Claude Code's default login on Linux: `~/.claude/.credentials.json`. */
  readonly slotFile: string;
  /** Folder of `cca`'s own items (vault and backups): one 0600 file each in a 0700 folder. */
  readonly vaultDir: string;
}

/** `Claude Code-credentials-<8 hex>` is how macOS names the login of a `CLAUDE_CONFIG_DIR` folder. */
export function isFolderLoginService(slotService: string, service: string): boolean {
  const prefix = `${slotService}-`;
  if (!service.startsWith(prefix)) return false;
  const suffix = service.slice(prefix.length);
  return suffix.length === FOLDER_SUFFIX_HEX_LENGTH && [...suffix].every((char) => HEX_DIGITS.includes(char));
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

/**
 * Linux backend. Claude Code keeps its login in a file there, not in a keychain, so:
 * - the slot service is `~/.claude/.credentials.json` (rewritten atomically, mode 0600; a symbolic link or a
 *   non-regular file there is refused, never followed);
 * - the login of a configuration folder is `<folder>/.credentials.json`, which cca reads directly (`vault import`,
 *   `vault login`), so a per-folder service name is not addressable here: reads find nothing, writes are refused;
 * - every other service (vault `claude-accounts.<id>` and backups) is a 0600 file in the 0700 vault folder.
 * There is no encryption at rest: the protection is file permissions, which is what Claude Code's own login has.
 */
export class CredentialsFileKeychain implements KeychainWithModificationTime {
  private readonly vault: FileKeychain;

  constructor(private readonly options: CredentialsFileKeychainOptions) {
    this.vault = new FileKeychain(options.vaultDir);
  }

  private isSlot(service: string): boolean {
    return service === this.options.slotService;
  }

  private isFolder(service: string): boolean {
    return isFolderLoginService(this.options.slotService, service);
  }

  async read(service: string, account: string): Promise<string | undefined> {
    if (this.isFolder(service)) return undefined;
    if (!this.isSlot(service)) return this.vault.read(service, account);
    try {
      return await readFile(this.options.slotFile, "utf8");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }

  async write(service: string, account: string, secret: string): Promise<void> {
    if (this.isFolder(service)) {
      throw new KeychainError(
        "the login of a configuration folder is its .credentials.json; cca does not write it through a service name",
      );
    }
    if (!this.isSlot(service)) return this.vault.write(service, account, secret);
    const { slotFile } = this.options;
    await mkdir(dirname(slotFile), { recursive: true, mode: 0o700 });
    await assertReplaceableFile(slotFile);
    await writePrivateFileAtomic(slotFile, secret);
  }

  async delete(service: string, account: string): Promise<void> {
    if (this.isFolder(service)) return;
    if (!this.isSlot(service)) return this.vault.delete(service, account);
    await rm(this.options.slotFile, { force: true });
  }

  async exists(service: string, account: string): Promise<boolean> {
    if (this.isFolder(service)) return false;
    if (!this.isSlot(service)) return this.vault.exists(service, account);
    try {
      await stat(this.options.slotFile);
      return true;
    } catch (error) {
      if (isMissing(error)) return false;
      throw error;
    }
  }

  async modifiedAt(service: string, account: string): Promise<Date | undefined> {
    if (this.isFolder(service)) return undefined;
    if (!this.isSlot(service)) return this.vault.modifiedAt(service, account);
    try {
      return (await stat(this.options.slotFile)).mtime;
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  }
}
