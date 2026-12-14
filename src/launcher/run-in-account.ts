import type { PlatformName } from "../core/platform.js";
import type { AccountRecord } from "../core/types.js";
import { type BaseEnv, buildAccountEnvironment } from "./account-environment.js";
import { LauncherError } from "./errors.js";
import type { AccountChooser, AccountDirectory, ProcessRunner } from "./ports.js";
import { type AccountSelector, resolveAccount } from "./resolve-account.js";

export interface RunDeps {
  readonly directory: AccountDirectory;
  readonly chooser: AccountChooser | undefined;
  readonly runner: ProcessRunner;
  readonly baseEnv: BaseEnv;
  readonly userHome: string;
  /** Default: macOS. Only changes the wording of a warning. */
  readonly platform?: PlatformName;
}

export interface RunRequest extends AccountSelector {
  /** Comando e argumentos (depois do `--`). */
  readonly command: readonly string[];
}

export interface RunOutcome {
  readonly exitCode: number;
  readonly account: AccountRecord;
  readonly via: "explicit" | "auto";
  readonly configDir: string | null;
  readonly warnings: readonly string[];
}

/** Resolves the account, builds the environment and runs the command with inherited stdio, propagating the exit code. */
export async function runInAccount(deps: RunDeps, request: RunRequest): Promise<RunOutcome> {
  const [command, ...args] = request.command;
  if (command === undefined) {
    throw new LauncherError("Give the command after --, for example: cca run --account work-a -- claude");
  }
  const { account, via } = await resolveAccount(deps.directory, deps.chooser, request);
  const environment = buildAccountEnvironment(account, deps.baseEnv, deps.userHome, deps.platform);
  const exitCode = await deps.runner.run({ command, args, env: environment.env, cwd: request.folder });
  return { exitCode, account, via, configDir: environment.configDir, warnings: environment.warnings };
}
