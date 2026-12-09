import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "../src/keychain/process-runner.js";

export interface RecordedCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

/** Quebra uma linha de comando do `security -i` em palavras, respeitando aspas duplas. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  let started = false;
  for (const character of line) {
    if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (character === " " && !quoted) {
      if (started) {
        tokens.push(current);
      }
      current = "";
      started = false;
    } else {
      current += character;
      started = true;
    }
  }
  if (started) {
    tokens.push(current);
  }
  return tokens;
}

function option(tokens: readonly string[], flag: string): string | undefined {
  const index = tokens.indexOf(flag);
  return index >= 0 ? tokens[index + 1] : undefined;
}

const MODIFICATION_STAMP = "20261207234800Z";

/**
 * Emulador mínimo do `/usr/bin/security` para teste: guarda itens em memória, reproduz os códigos de saída
 * (44 = não achado) e registra argv e stdin de cada chamada, para provar onde o segredo viaja.
 */
export class FakeSecurityRunner implements ProcessRunner {
  readonly calls: RecordedCall[] = [];
  readonly items = new Map<string, string>();

  async run(file: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ file, args: [...args], input: options?.input });
    if (args[0] === "-i") {
      return this.interactive(options?.input ?? "");
    }
    return this.direct(args);
  }

  private key(service: string | undefined, account: string | undefined): string {
    return `${service ?? ""}\u0000${account ?? ""}`;
  }

  private interactive(input: string): ProcessResult {
    for (const line of input.split("\n").filter((entry) => entry.length > 0)) {
      const tokens = tokenize(line);
      if (tokens[0] === "add-generic-password") {
        const hex = option(tokens, "-X") ?? "";
        this.items.set(
          this.key(option(tokens, "-s"), option(tokens, "-a")),
          Buffer.from(hex, "hex").toString("utf8"),
        );
      } else {
        return { exitCode: 1, stdout: "", stderr: "comando desconhecido" };
      }
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  private direct(args: readonly string[]): ProcessResult {
    const stored = this.items.get(this.key(option(args, "-s"), option(args, "-a")));
    if (args[0] === "find-generic-password") {
      if (stored === undefined) {
        return { exitCode: 44, stdout: "", stderr: "item não encontrado" };
      }
      if (args.includes("-w")) {
        return { exitCode: 0, stdout: `${stored}\n`, stderr: "" };
      }
      const attributes = `keychain: "login.keychain-db"\n    "mdat"<timedate>=0x3230323631323037323334383030 5A00  "${MODIFICATION_STAMP}\\000"\n`;
      return { exitCode: 0, stdout: attributes, stderr: "" };
    }
    if (args[0] === "add-generic-password") {
      const hex = option(args, "-X") ?? "";
      this.items.set(
        this.key(option(args, "-s"), option(args, "-a")),
        Buffer.from(hex, "hex").toString("utf8"),
      );
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "delete-generic-password") {
      if (stored === undefined) {
        return { exitCode: 44, stdout: "", stderr: "item não encontrado" };
      }
      this.items.delete(this.key(option(args, "-s"), option(args, "-a")));
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return { exitCode: 2, stdout: "", stderr: "uso inválido" };
  }
}
