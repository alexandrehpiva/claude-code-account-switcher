import type { Command } from "commander";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { resolvePaths } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { recordStalledSession } from "../wake/record.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

/** Largest event JSON read from stdin (a hook event is a few hundred bytes). */
const MAX_STDIN_BYTES = 1024 * 1024;

export interface WakeCliDeps extends SwapCliDeps {
  /** External programs (`ps`). Default: the real ones; tests inject a fake. */
  readonly commandRunner?: CommandRunner;
  /** Reads the hook event. Default: all of stdin (empty when stdin is a terminal). */
  readonly readStdin?: () => Promise<string>;
}

async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY === true) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_STDIN_BYTES) break;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function registerWakeCommands(program: Command, deps: WakeCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const clock = deps.clock ?? systemClock;
  const wake = program
    .command("wake")
    .description(
      "Sessions that Claude Code stopped on a usage limit: record, list and wake them after a swap.",
    );

  wake
    .command("record")
    .description(
      "Reads a Claude Code StopFailure event on stdin and records the stopped session (used by the limit hook). Always exits 0.",
    )
    .option("--pid <pid>", "pid of the process that fired the hook (its `claude` ancestor is looked up)")
    .action(async (options: { pid?: string }) => {
      try {
        const pid = Number(options.pid);
        await recordStalledSession(
          { paths: resolvePaths(deps.env), clock, commands: deps.commandRunner ?? realCommandRunner },
          await (deps.readStdin ?? readAllStdin)(),
          Number.isInteger(pid) && pid > 1 ? pid : null,
        );
      } catch {
        // The hook must never fail or print because of the registry: a missed record only means a missed wake.
      }
      runtime.setExitCode(0);
    });
}
