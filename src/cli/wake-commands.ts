import type { Command } from "commander";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig } from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { executableFinder } from "../auto/schedule.js";
import { resolvePaths, searchPathOf } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { createNotifier } from "../notify/create-notifier.js";
import { stderrTerminalWriter } from "../notify/fallback-notifier.js";
import type { Notifier } from "../notify/notifier.js";
import { osChannelFor } from "../notify/os-real.js";
import { resolveNotifySettings } from "../notify/settings.js";
import { UserFacingError } from "../registry/user-error.js";
import { systemProcessAlive } from "../swap/lock.js";
import { DetachedClaudeLauncher, type WakeLauncher } from "../wake/detached-launcher.js";
import { recordStalledSession } from "../wake/record.js";
import { StalledSessionStore } from "../wake/stalled-sessions.js";
import { ageText, eligibleSessions, folderNameOf, runWake, WakeTrigger } from "../wake/wake-run.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

/** Largest event JSON read from stdin (a hook event is a few hundred bytes). */
const MAX_STDIN_BYTES = 1024 * 1024;

export interface WakeCliDeps extends SwapCliDeps {
  /** External programs (`ps`). Default: the real ones; tests inject a fake. */
  readonly commandRunner?: CommandRunner;
  /** Reads the hook event. Default: all of stdin (empty when stdin is a terminal). */
  readonly readStdin?: () => Promise<string>;
  /** Tests only: replaces the notification sending. Default: `notify.command` from auto.json, else WhatsApp with fallback. */
  readonly notifier?: Notifier;
  /** Tests only: replaces the detached `claude --resume`. */
  readonly launcher?: WakeLauncher;
  /** Tests only: replaces the liveness check of a session's pid. */
  readonly isProcessAlive?: (pid: number) => boolean;
  /** Finds `claude`, `wa` and a custom notification program. Default: searches the PATH. */
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly claudeCommand?: string;
  readonly writeTerminal?: ((text: string) => void) | null;
}

const JSON_INDENT = 2;
const SHORT_ID_LENGTH = 8;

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
  const { io, setExitCode } = runtime;
  const isAlive = deps.isProcessAlive ?? systemProcessAlive;

  /** Active account after looking at the slot, so a switch made outside cca counts. null = unknown. */
  async function activeAccount(): Promise<string | null> {
    const { swapper } = runtime.context();
    try {
      await swapper.syncWithSlot();
      return (await swapper.loadState()).activeAccountId;
    } catch {
      return null;
    }
  }
  async function loadConfig(): Promise<AutoConfig | null> {
    try {
      return (await new AutoConfigStore(resolvePaths(deps.env).autoConfigFile).load()) ?? defaultAutoConfig();
    } catch (error) {
      io.err(error instanceof UserFacingError ? error.message : "could not read auto.json");
      setExitCode(2);
      return null;
    }
  }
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

  wake
    .command("list")
    .description("Shows the stopped sessions on record and whether a wake would pick each one.")
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      const paths = resolvePaths(deps.env);
      const sessions = await new StalledSessionStore(paths.stalledSessionsFile, clock).list();
      const active = await activeAccount();
      const eligible = new Set(eligibleSessions(sessions, active, false).map((session) => session.sessionId));
      const now = clock.now();
      const rows = sessions.map((session) => ({
        sessionId: session.sessionId,
        folder: folderNameOf(session),
        stoppedAt: session.at,
        age: ageText(session.at, now),
        accountId: session.accountId,
        processOpen: session.pid === null ? null : isAlive(session.pid),
        woken: session.wokenAt !== null,
        wouldWake: eligible.has(session.sessionId),
      }));
      if (options.json === true) {
        io.out(JSON.stringify({ version: 1, activeAccountId: active, sessions: rows }, null, JSON_INDENT));
        return;
      }
      if (rows.length === 0) {
        io.out("No stopped session on record.");
        return;
      }
      for (const row of rows) {
        const open = row.processOpen === null ? "pid unknown" : row.processOpen ? "still open" : "closed";
        const state = row.woken ? "already woken" : row.wouldWake ? "would wake" : "waiting (same account)";
        io.out(
          `${row.sessionId.slice(0, SHORT_ID_LENGTH)}  ${row.folder}  stopped ${row.age} ago  account ${row.accountId ?? "?"}  ${open}  ${state}`,
        );
      }
    });

  wake
    .command("run")
    .description(
      "Wakes the stopped sessions whose account changed since they stopped (wake.mode in auto.json: notify or resume).",
    )
    .option("--force", "also wake sessions that stopped on the account that is active now")
    .option("--dry-run", "shows what would be done without sending, starting or marking anything")
    .option("--json", "stable JSON output")
    .action(async (options: { force?: boolean; dryRun?: boolean; json?: boolean }) => {
      const config = await loadConfig();
      if (config === null) return;
      const paths = resolvePaths(deps.env);
      const commands = deps.commandRunner ?? realCommandRunner;
      const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(deps.env));
      const osChannel = osChannelFor(deps.os, process.env, resolveExecutable);
      const claude = (await resolveExecutable("claude")) ?? deps.claudeCommand ?? "claude";
      const stamp = (line: string): void => io.out(`[${clock.now().toISOString()}] ${line}`);
      const result = await runWake({
        paths,
        clock,
        config: config.wake,
        notifier:
          deps.notifier ??
          createNotifier({
            runner: commands,
            settings: resolveNotifySettings(config.notify),
            ...(osChannel === undefined ? {} : { os: osChannel }),
            writeTerminal: deps.writeTerminal === undefined ? stderrTerminalWriter() : deps.writeTerminal,
            log: stamp,
            resolveExecutable,
          }),
        launcher: deps.launcher ?? new DetachedClaudeLauncher({ claudeCommand: claude }),
        isProcessAlive: isAlive,
        activeAccountId: await activeAccount(),
        force: options.force === true,
        dryRun: options.dryRun === true,
        trigger: WakeTrigger.Manual,
        log: options.json === true ? () => undefined : stamp,
      });
      if (options.json === true) io.out(JSON.stringify({ version: 1, ...result }, null, JSON_INDENT));
      setExitCode(result.action === "failed" ? 1 : 0);
    });

  wake
    .command("clear")
    .description("Forgets every stopped session on record (nothing is woken).")
    .action(async () => {
      const cleared = await new StalledSessionStore(
        resolvePaths(deps.env).stalledSessionsFile,
        clock,
      ).clear();
      io.out(`Forgot ${cleared} stopped session${cleared === 1 ? "" : "s"}.`);
    });
}
