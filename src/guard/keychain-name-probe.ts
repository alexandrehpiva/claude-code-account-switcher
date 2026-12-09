import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { SLOT_SERVICE } from "../swap/constants.js";
import { folderCredentialService } from "../swap/identity.js";

const PROBE_TIMEOUT_MS = 40_000;
const MAX_PROBE_ATTEMPTS = 6;
const ARGUMENT_SEPARATOR = "--cca-argv-end--";

export interface KeychainNameProbeResult {
  /** true = o binário consultou exatamente o nome do item que o cca grava para a pasta do laboratório. */
  readonly ok: boolean;
  /** Nome que o cca usaria (`Claude Code-credentials-<8 hex do SHA-256 da pasta>`). */
  readonly expected: string;
  /** Nomes de serviço que o binário pediu ao `security`, na ordem. Só nomes de item, nunca segredo. */
  readonly observed: readonly string[];
}

/** Lê o registro do `security` de mentira (um argumento por linha, `--cca-argv-end--` entre chamadas). */
export function serviceNamesFromArgvLog(log: string): string[] {
  const names: string[] = [];
  let args: string[] = [];
  for (const line of log.split("\n")) {
    if (line === ARGUMENT_SEPARATOR) {
      const flag = args.indexOf("-s");
      const value = flag >= 0 ? args[flag + 1] : undefined;
      if (args[0] === "find-generic-password" && value !== undefined) names.push(value);
      args = [];
    } else {
      args.push(line);
    }
  }
  return names;
}

/**
 * O Claude Code monta o nome do item do Keychain em tempo de execução, então não dá para ler o nome nos bytes do
 * binário (no 2.1.339 o sufixo `-credentials` nem existe mais como literal). Aqui o binário roda de verdade, sem
 * login, com um `security` de mentira no PATH que só registra os argumentos e responde "item não existe". Nada toca
 * o Keychain real, a rede nem as pastas reais: HOME e CLAUDE_CONFIG_DIR são temporários.
 */
export async function probeKeychainServiceNames(
  binaryPath: string,
  baseEnv: Readonly<Record<string, string | undefined>> = process.env,
): Promise<KeychainNameProbeResult> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-keychain-name-"));
  try {
    const shimDir = join(root, "bin");
    const home = join(root, "home");
    const configDir = join(root, "slot");
    const logFile = join(root, "security-argv.log");
    for (const dir of [shimDir, home, configDir]) await mkdir(dir, { recursive: true });
    const shim = join(shimDir, "security");
    await writeFile(
      shim,
      `#!/bin/sh\n{ printf '%s\\n' "$@"; printf '%s\\n' '${ARGUMENT_SEPARATOR}'; } >> "${logFile}"\nexit 44\n`,
    );
    await chmod(shim, 0o755);
    const env: Record<string, string> = {
      PATH: [shimDir, "/usr/bin", "/bin", ...(baseEnv.PATH ?? "").split(delimiter)].join(delimiter),
      HOME: home,
      USER: "cca-lab",
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    };
    const expected = folderCredentialService(SLOT_SERVICE, configDir);
    let log = "";
    // O Claude Code sai logo ao ver "não logado" e pode encerrar antes da segunda consulta ao Keychain (corrida
    // observada no 2.1.339: às vezes só o nome legado, às vezes só o atual). Repete até ver o nome esperado.
    for (let attempt = 0; attempt < MAX_PROBE_ATTEMPTS; attempt++) {
      await new Promise<void>((resolve) => {
        const child = spawn(binaryPath, ["-p", "hi"], { env, stdio: ["ignore", "ignore", "ignore"] });
        const timer = setTimeout(() => child.kill("SIGKILL"), PROBE_TIMEOUT_MS);
        child.on("error", () => resolve());
        child.on("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      try {
        log = await readFile(logFile, "utf8");
      } catch {
        // o binário nunca chamou o security nesta tentativa
      }
      if (serviceNamesFromArgvLog(log).includes(expected)) break;
    }
    const observed = serviceNamesFromArgvLog(log);
    return { ok: observed.includes(expected), expected, observed };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
