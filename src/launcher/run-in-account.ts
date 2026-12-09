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

/** Resolve a conta, monta o ambiente e executa o comando com stdio herdado, propagando o código de saída. */
export async function runInAccount(deps: RunDeps, request: RunRequest): Promise<RunOutcome> {
  const [command, ...args] = request.command;
  if (command === undefined) {
    throw new LauncherError(
      "Informe o comando depois de --, por exemplo: cca run --account work-a -- claude",
    );
  }
  const { account, via } = await resolveAccount(deps.directory, deps.chooser, request);
  const environment = buildAccountEnvironment(account, deps.baseEnv, deps.userHome);
  const exitCode = await deps.runner.run({ command, args, env: environment.env, cwd: request.folder });
  return { exitCode, account, via, configDir: environment.configDir, warnings: environment.warnings };
}
