import { Command, CommanderError } from "commander";
import { AppError, type FailureSink, reportFailure } from "../app/errors.js";
import { ErrorCode } from "../core/error-codes.js";
import { packageVersion } from "../core/version.js";
import { registerAppCommands } from "./app-commands.js";
import { registerAutoCommands } from "./auto-commands.js";
import { registerGuardCommands } from "./guard-commands.js";
import { registerLauncherCommands } from "./launcher-commands.js";
import { registerMcpCommands } from "./mcp-commands.js";
import { registerNotifyCommands } from "./notify-commands.js";
import { registerPriorityCommands } from "./priority-commands.js";
import { registerRegistryCommands } from "./registry-commands.js";
import { registerRouterCommands } from "./router-commands.js";
import { registerSwapCommands } from "./swap-commands.js";
import { registerUpdateCommands } from "./update-commands.js";
import { registerUsageCommands } from "./usage-commands.js";
import { registerWakeCommands } from "./wake-commands.js";

/** The whole command tree of `cca`. `main.ts` runs it; tests build it to check what is registered. */
export function buildProgram(): Command {
  // Usage mistakes throw instead of exiting, so `runCli` can report them in the shape the caller asked for.
  const program = new Command("cca")
    .description("Claude Code accounts: registry, usage, launcher and hot swap.")
    .version(packageVersion(), "-V, --version", "prints the version of cca and exits")
    .exitOverride();
  registerRegistryCommands(program);
  registerLauncherCommands(program);
  registerSwapCommands(program);
  registerAutoCommands(program);
  registerGuardCommands(program);
  registerRouterCommands(program);
  registerWakeCommands(program);
  registerMcpCommands(program);
  registerUpdateCommands(program);
  registerNotifyCommands(program);
  registerUsageCommands(program);
  registerAppCommands(program);
  registerPriorityCommands(program);
  return program;
}

const HELP_AND_VERSION_CODES: readonly string[] = [
  "commander.helpDisplayed",
  "commander.help",
  "commander.version",
];

/** Whether the caller asked for machine-readable output (`--json` or `--events`) before any `--`. */
export function wantsStructuredOutput(argv: readonly string[]): boolean {
  const end = argv.indexOf("--");
  const own = end === -1 ? argv : argv.slice(0, end);
  return own.some((arg) => arg === "--json" || arg === "--events" || arg.startsWith("--events="));
}

/**
 * Runs the program. A failure that a command did not handle itself (and a usage mistake such as an unknown option)
 * is printed as the error envelope when the caller asked for `--json` or `--events`; otherwise it behaves as before.
 */
export async function runCli(
  program: Command,
  argv: readonly string[],
  sink: FailureSink = {
    io: { out: (text) => process.stdout.write(`${text}\n`) },
    setExitCode: (code) => {
      process.exitCode = code;
    },
  },
): Promise<void> {
  try {
    await program.parseAsync([...argv]);
  } catch (error) {
    if (error instanceof CommanderError) {
      if (HELP_AND_VERSION_CODES.includes(error.code)) {
        // `--help` and `--version` end with 0. A command that needs a subcommand and got none (`cca`, `cca account`)
        // shows its help and ends with 1, as it always did.
        if (error.exitCode !== 0) sink.setExitCode(error.exitCode);
        return;
      }
      if (wantsStructuredOutput(argv.slice(2))) {
        reportFailure(sink, new AppError(ErrorCode.InvalidInput, error.message), error.exitCode || 1);
      } else {
        sink.setExitCode(error.exitCode || 1);
      }
      return;
    }
    if (wantsStructuredOutput(argv.slice(2))) {
      reportFailure(sink, error);
      return;
    }
    throw error;
  }
}
