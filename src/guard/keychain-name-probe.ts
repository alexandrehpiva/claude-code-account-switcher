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
  /** true = the binary queried exactly the item name that cca writes for the lab folder. */
  readonly ok: boolean;
  /** Name cca would use (`Claude Code-credentials-<8 hex of the folder's SHA-256>`). */
  readonly expected: string;
  /** Service names the binary asked `security` for, in order. Item names only, never a secret. */
  readonly observed: readonly string[];
}

/** Reads the log of the fake `security` (one argument per line, `--cca-argv-end--` between calls). */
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
 * Claude Code builds the Keychain item name at runtime, so the name cannot be read from the binary's bytes
 * (in 2.1.339 the `-credentials` suffix no longer even exists as a literal). Here the binary really runs, without
 * a login, with a fake `security` on the PATH that only records the arguments and answers "item does not exist".
 * Nothing touches the real Keychain, the network or the real folders: HOME and CLAUDE_CONFIG_DIR are temporary.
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
    // Claude Code exits right after seeing "not logged in" and may quit before the second Keychain lookup (a race
    // observed in 2.1.339: sometimes only the legacy name, sometimes only the current one). Retry until the expected name shows up.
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
        // the binary never called security in this attempt
      }
      if (serviceNamesFromArgvLog(log).includes(expected)) break;
    }
    const observed = serviceNamesFromArgvLog(log);
    return { ok: observed.includes(expected), expected, observed };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
