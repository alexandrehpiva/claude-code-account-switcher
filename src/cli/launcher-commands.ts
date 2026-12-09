import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { resolvePaths } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import {
  ChoiceService,
  IntegratedAccountDirectory,
  RegistryAccountChooser,
} from "../integration/choice-service.js";
import {
  type AccountChooser,
  type AccountDirectory,
  type BaseEnv,
  buildAccountEnvironment,
  buildVscodeSnippet,
  type ConfirmPrompt,
  folderSettingsPath,
  getAccountOrFail,
  LauncherError,
  LaunchUrgency,
  NodeProcessRunner,
  type ProcessRunner,
  renderShellEnv,
  renderVscodeSnippet,
  resolveConfigDir,
  runInAccount,
  type VscodeSnippet,
  VscodeVia,
  vscodeNotes,
  writeVscodeSettings,
} from "../launcher/index.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE } from "../meter/time.js";

/** Dependências injetáveis dos comandos do launcher (testes usam fakes; a ligação real é feita em createDefaultLauncherDeps). */
export interface LauncherCliDeps {
  readonly directory: AccountDirectory;
  /** Escolha automática da onda 1; ausente = `--auto` informa que ainda não está ligada. */
  readonly chooser?: AccountChooser;
  readonly runner: ProcessRunner;
  readonly confirm: ConfirmPrompt;
  readonly baseEnv: BaseEnv;
  readonly userHome: string;
  readonly cwd: string;
  /** true quando há terminal interativo para confirmar uma gravação. */
  readonly interactive: boolean;
  stdout(text: string): void;
  stderr(text: string): void;
  setExitCode(code: number): void;
}

async function askYesNo(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${message} [s/N] `);
    return answer.trim().toLowerCase() === "s";
  } finally {
    rl.close();
  }
}

/**
 * Ligação definitiva com a onda 1 e a onda 3: o diretório lê o registro com `vaulted` e o slot vindos do cofre, e
 * `--auto` usa o `chooseAccount` real (registro + medidor em cache + política + reservas). A leitura provisória
 * `FileAccountDirectory` continua exportada por `src/launcher`, mas não é mais a ligação padrão.
 */
export function createDefaultLauncherDeps(): LauncherCliDeps {
  const paths = resolvePaths();
  const source = new AccountSource(paths);
  const service = new ChoiceService({
    paths,
    clock: systemClock,
    source,
    meter: createDefaultMeter({
      paths,
      clock: systemClock,
      runner: realProcessRunner,
      claudeCommand: "claude",
      timeZone: DEFAULT_TIME_ZONE,
    }),
    timeZone: DEFAULT_TIME_ZONE,
  });
  return {
    directory: new IntegratedAccountDirectory(source),
    chooser: new RegistryAccountChooser(service, true),
    runner: new NodeProcessRunner(),
    confirm: askYesNo,
    // Exceção consciente à regra "só paths.ts lê process.env": o filho precisa herdar o ambiente do dono.
    baseEnv: process.env,
    userHome: paths.userHome,
    cwd: process.cwd(),
    interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    setExitCode: (code) => {
      process.exitCode = code;
    },
  };
}

interface RunOptions {
  account?: string;
  auto?: boolean;
  folder?: string;
  urgency: LaunchUrgency;
  quiet?: boolean;
}

interface VscodeOptions {
  folder?: string;
  via: VscodeVia;
  write?: boolean;
}

/** Comandos do launcher: run, env, vscode-setting. */
export function registerLauncherCommands(
  program: Command,
  deps: LauncherCliDeps = createDefaultLauncherDeps(),
): void {
  const guard = <Args extends unknown[]>(action: (...args: Args) => Promise<void>) => {
    return async (...args: Args) => {
      try {
        await action(...args);
      } catch (error) {
        if (error instanceof LauncherError) {
          deps.stderr(`${error.message}\n`);
          deps.setExitCode(error.exitCode);
          return;
        }
        throw error;
      }
    };
  };

  program
    .command("run")
    .description(
      "Executa um comando já na conta escolhida (CLAUDE_CONFIG_DIR por conta). Ex.: cca run --account work-a -- claude",
    )
    .option("--account <id>", "conta pelo id do registro")
    .option("--auto", "escolhe a conta pelo registro, uso e política")
    .option("--folder <pasta>", "pasta de trabalho (padrão: a atual); também é o diretório do comando")
    .addOption(
      program
        .createOption("--urgency <urgencia>", "urgência da escolha automática")
        .choices([LaunchUrgency.Background, LaunchUrgency.Interactive])
        .default(LaunchUrgency.Interactive),
    )
    .option("--quiet", "não mostra a conta usada")
    .argument("<comando...>", "comando e argumentos, depois de --")
    .action(
      guard(async (command: string[], options: RunOptions) => {
        const folder = resolve(deps.cwd, options.folder ?? ".");
        const outcome = await runInAccount(
          {
            directory: deps.directory,
            chooser: deps.chooser,
            runner: deps.runner,
            baseEnv: deps.baseEnv,
            userHome: deps.userHome,
          },
          { accountId: options.account, auto: options.auto, folder, urgency: options.urgency, command },
        );
        for (const warning of outcome.warnings) deps.stderr(`Aviso: ${warning}\n`);
        if (options.quiet !== true) {
          const how = outcome.via === "auto" ? "escolhida automaticamente" : "informada";
          const where = outcome.configDir === null ? "slot padrão" : outcome.configDir;
          deps.stderr(`Conta ${outcome.account.id} (${outcome.account.label}), ${how}; pasta: ${where}\n`);
        }
        deps.setExitCode(outcome.exitCode);
      }),
    );

  program
    .command("env")
    .description('Imprime as linhas de shell da conta. Ex.: eval "$(cca env work-a)"')
    .argument("<conta>", "id da conta")
    .action(
      guard(async (accountId: string) => {
        const account = await getAccountOrFail(deps.directory, accountId);
        const environment = buildAccountEnvironment(account, {}, deps.userHome);
        for (const warning of environment.warnings) deps.stderr(`Aviso: ${warning}\n`);
        deps.stdout(renderShellEnv(environment.configDir));
      }),
    );

  program
    .command("vscode-setting")
    .description(
      "Imprime o trecho de settings do VS Code da pasta de trabalho para a conta (só imprime; --write grava)",
    )
    .argument("<conta>", "id da conta")
    .option("--folder <pasta>", "pasta de trabalho (padrão: a atual)")
    .addOption(
      program
        .createOption("--via <modo>", "como o VS Code abre o Claude Code")
        .choices([VscodeVia.Panel, VscodeVia.Terminal])
        .default(VscodeVia.Panel),
    )
    .option("--write", "grava em <pasta>/.vscode/settings.json depois da sua confirmação")
    .action(
      guard(async (accountId: string, options: VscodeOptions) => {
        const account = await getAccountOrFail(deps.directory, accountId);
        const folder = resolve(deps.cwd, options.folder ?? ".");
        const snippet: VscodeSnippet = buildVscodeSnippet(
          resolveConfigDir(account, deps.userHome),
          options.via,
        );
        const notes: readonly string[] = vscodeNotes(options.via);
        const target = folderSettingsPath(folder);
        if (options.write !== true) {
          deps.stderr(`Trecho para ${target} (nada foi gravado; use --write para gravar):\n`);
          deps.stdout(renderVscodeSnippet(snippet));
          for (const note of notes) deps.stderr(`Nota: ${note}\n`);
          return;
        }
        if (!deps.interactive) {
          throw new LauncherError(
            "Sem terminal interativo: não gravo sem a sua confirmação. Rode sem --write e cole o trecho.",
          );
        }
        for (const note of notes) deps.stderr(`Nota: ${note}\n`);
        const result = await writeVscodeSettings(folder, snippet, deps.confirm);
        deps.stderr(result.written ? `Gravado em ${result.path}\n` : "Nada foi gravado.\n");
      }),
    );
}
