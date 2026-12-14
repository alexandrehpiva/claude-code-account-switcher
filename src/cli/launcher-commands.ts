import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { resolvePaths } from "../core/paths.js";
import { type PlatformName, platformOf } from "../core/platform.js";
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

/** Injectable dependencies of the launcher commands (tests use fakes; the real wiring is done in createDefaultLauncherDeps). */
export interface LauncherCliDeps {
  readonly directory: AccountDirectory;
  /** Automatic account choice; when absent, `--auto` reports that it is not available. */
  readonly chooser?: AccountChooser;
  readonly runner: ProcessRunner;
  readonly confirm: ConfirmPrompt;
  readonly baseEnv: BaseEnv;
  readonly userHome: string;
  /** Default: the platform this process runs on. */
  readonly platform?: PlatformName;
  readonly cwd: string;
  /** true when there is an interactive terminal to confirm a write. */
  readonly interactive: boolean;
  stdout(text: string): void;
  stderr(text: string): void;
  setExitCode(code: number): void;
}

async function askYesNo(message: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await rl.question(`${message} [y/N] `);
    return answer.trim().toLowerCase() === "y";
  } finally {
    rl.close();
  }
}

/**
 * Real wiring: the directory reads the registry with `vaulted` and the slot coming from the vault, and `--auto` uses
 * the real `chooseAccount` (registry + cached meter + policy + reservations). The simple reader
 * `FileAccountDirectory` is still exported by `src/launcher`, but it is not the default wiring.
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
    // Deliberate exception to the rule "only paths.ts reads process.env": the child must inherit the user's environment.
    baseEnv: process.env,
    userHome: paths.userHome,
    platform: platformOf(),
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

/** Launcher commands: run, env, vscode-setting. */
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
      "Runs a command already in the chosen account (CLAUDE_CONFIG_DIR per account). E.g.: cca run --account work-a -- claude",
    )
    .option("--account <id>", "account by its registry id")
    .option("--auto", "chooses the account from the registry, usage and policy")
    .option("--folder <folder>", "working folder (default: the current one); also the command's directory")
    .addOption(
      program
        .createOption("--urgency <urgency>", "urgency of the automatic choice")
        .choices([LaunchUrgency.Background, LaunchUrgency.Interactive])
        .default(LaunchUrgency.Interactive),
    )
    .option("--quiet", "does not show the account used")
    .argument("<command...>", "command and arguments, after --")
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
            ...(deps.platform === undefined ? {} : { platform: deps.platform }),
          },
          { accountId: options.account, auto: options.auto, folder, urgency: options.urgency, command },
        );
        for (const warning of outcome.warnings) deps.stderr(`Warning: ${warning}\n`);
        if (options.quiet !== true) {
          const how = outcome.via === "auto" ? "chosen automatically" : "given";
          const where = outcome.configDir === null ? "default slot" : outcome.configDir;
          deps.stderr(`Account ${outcome.account.id} (${outcome.account.label}), ${how}; folder: ${where}\n`);
        }
        deps.setExitCode(outcome.exitCode);
      }),
    );

  program
    .command("env")
    .description('Prints the shell lines for the account. E.g.: eval "$(cca env work-a)"')
    .argument("<account>", "account id")
    .action(
      guard(async (accountId: string) => {
        const account = await getAccountOrFail(deps.directory, accountId);
        const environment = buildAccountEnvironment(account, {}, deps.userHome, deps.platform);
        for (const warning of environment.warnings) deps.stderr(`Warning: ${warning}\n`);
        deps.stdout(renderShellEnv(environment.configDir));
      }),
    );

  program
    .command("vscode-setting")
    .description(
      "Prints the VS Code settings snippet of the working folder for the account (print only; --write writes it)",
    )
    .argument("<account>", "account id")
    .option("--folder <folder>", "working folder (default: the current one)")
    .addOption(
      program
        .createOption("--via <mode>", "how VS Code opens Claude Code")
        .choices([VscodeVia.Panel, VscodeVia.Terminal])
        .default(VscodeVia.Panel),
    )
    .option("--write", "writes to <folder>/.vscode/settings.json after your confirmation")
    .action(
      guard(async (accountId: string, options: VscodeOptions) => {
        const account = await getAccountOrFail(deps.directory, accountId);
        const folder = resolve(deps.cwd, options.folder ?? ".");
        const snippet: VscodeSnippet = buildVscodeSnippet(
          resolveConfigDir(account, deps.userHome),
          options.via,
          deps.platform,
        );
        const notes: readonly string[] = vscodeNotes(options.via, deps.platform);
        const target = folderSettingsPath(folder);
        if (options.write !== true) {
          deps.stderr(`Snippet for ${target} (nothing was written; use --write to write it):\n`);
          deps.stdout(renderVscodeSnippet(snippet));
          for (const note of notes) deps.stderr(`Note: ${note}\n`);
          return;
        }
        if (!deps.interactive) {
          throw new LauncherError(
            "No interactive terminal: nothing is written without your confirmation. Run without --write and paste the snippet.",
          );
        }
        for (const note of notes) deps.stderr(`Note: ${note}\n`);
        const result = await writeVscodeSettings(folder, snippet, deps.confirm);
        deps.stderr(result.written ? `Written to ${result.path}\n` : "Nothing was written.\n");
      }),
    );
}
