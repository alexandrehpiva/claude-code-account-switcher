import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { failCommand } from "../app/errors.js";
import { reportScheduleJson } from "../app/schedule-output.js";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig } from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { realSleep, type Sleep } from "../auto/run-lock.js";
import { executableFinder, fileExistsAt } from "../auto/schedule.js";
import { ErrorCode } from "../core/error-codes.js";
import { searchPathOf } from "../core/paths.js";
import { Platform, type PlatformName, platformOf, ScheduledJob } from "../core/platform.js";
import { installedMarkerFile } from "../core/schedule-files.js";
import { systemClock } from "../core/types.js";
import { discoverBinaries } from "../guard/binaries.js";
import { type CheckReport, runGuardCheck, VersionStatus } from "../guard/check.js";
import { extensionsDirectoriesFor, marksFor, STATIC_MARKS } from "../guard/constants.js";
import { GuardService } from "../guard/guard-service.js";
import { type DetachedLauncher, healOnce, realDetachedLauncher } from "../guard/heal.js";
import { LAB_SCRIPTS, type LabRunner, ScriptLabRunner } from "../guard/lab-runner.js";
import { type ScanResult, scanBinaryForMarks } from "../guard/mark-scanner.js";
import {
  type GuardScheduleContext,
  installGuardSchedule,
  uninstallGuardSchedule,
} from "../guard/schedule.js";
import { assessGuard, describeSilence, runWatchdog, type WatchdogReport } from "../guard/watchdog.js";
import type { AccountChooser } from "../launcher/ports.js";
import { createNotifier } from "../notify/create-notifier.js";
import { stderrTerminalWriter } from "../notify/fallback-notifier.js";
import type { Notifier } from "../notify/notifier.js";
import { osChannelFor } from "../notify/os-real.js";
import { resolveNotifySettings } from "../notify/settings.js";
import { WA_PROGRAM } from "../notify/whatsapp-notifier.js";
import { UserFacingError } from "../registry/user-error.js";
import { checkRouter } from "../router/router-check.js";
import { fetchRouterHealth, type RouterProbe } from "../router/router-probe.js";
import { stableNodePath } from "./auto-commands.js";
import { createDefaultLauncherDeps } from "./launcher-commands.js";
import { scheduledEnv } from "./scheduled-env.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;

const NO_CHOOSER_MESSAGE =
  "Automatic account choice is not enabled; self-heal cannot check for accounts with headroom.";

export interface GuardCliDeps extends SwapCliDeps {
  /** External programs (`claude --version`, `git`, `launchctl` or `systemctl`, notification). Default: the real ones; tests inject a fake. */
  readonly commandRunner?: CommandRunner;
  /** Tests only: replaces notification sending. Default: `notify.command` of auto.json, else WhatsApp with fallback. */
  readonly notifier?: Notifier;
  /** Terminal for the fallback notification. Default: stderr when it is a terminal, else none. */
  readonly writeTerminal?: ((text: string) => void) | null;
  /** One VS Code extensions folder to look in (tests). Default: `~/.vscode/extensions`, plus `~/.vscode-server/extensions` on Linux. */
  readonly extensionsDir?: string;
  /** Finds `claude` and the notify program on the PATH. Default: searches the PATH. */
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly fileExists?: (file: string) => Promise<boolean>;
  readonly listDirectory?: (directory: string) => Promise<readonly string[]>;
  readonly resolvePath?: (file: string) => Promise<string>;
  /** Tests only: replaces reading the binary's bytes. */
  readonly scan?: (file: string, marks: typeof STATIC_MARKS) => Promise<ScanResult>;
  /** Tests only: replaces the lab (fictional accounts + real `claude`). */
  readonly lab?: LabRunner;
  /** Tests only: replaces the choice of an account with headroom for self-heal. Default: the one from `cca run --auto`. */
  readonly chooser?: AccountChooser;
  /** Tests only: replaces the background launch of self-heal. */
  readonly launcher?: DetachedLauncher;
  /** The cca repository. Default: the one containing this file (dist/ or src/). */
  readonly repoRoot?: string;
  /** Folder of the self-heal worktree. Default: `<repo>/../claude-accounts-wt`. */
  readonly worktreeRoot?: string;
  readonly mainScript?: string;
  readonly nodePath?: string;
  readonly uid?: number;
  /** macOS: path of the guard's `.plist`. */
  readonly launchAgentFile?: string;
  /** Tests only: replaces the wait after a watchdog restart. */
  readonly sleep?: Sleep;
  /** Tests only: replaces the health probe of the local router. */
  readonly routerProbe?: RouterProbe;
}

/** `cca guard`: checks new Claude Code versions without an LLM, pauses swapping if something broke and tries to fix itself. */
export function registerGuardCommands(program: Command, deps: GuardCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode } = runtime;
  const clock = deps.clock ?? systemClock;
  const commands = deps.commandRunner ?? realCommandRunner;

  const repoRoot = deps.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const mainScript = deps.mainScript ?? join(repoRoot, "dist", "cli", "main.js");
  const nodePath = deps.nodePath ?? stableNodePath(process.execPath);
  const env = deps.env ?? process.env;
  const platform: PlatformName = deps.platform ?? platformOf();
  const extensionsDirs =
    deps.extensionsDir === undefined
      ? extensionsDirectoriesFor(platform, env.CCA_USER_HOME ?? homedir())
      : [deps.extensionsDir];
  const extensionsDir =
    extensionsDirs.at(-1) ?? join(env.CCA_USER_HOME ?? homedir(), ".vscode", "extensions");
  const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(env));
  const fileExists = deps.fileExists ?? fileExistsAt;
  const osChannel = osChannelFor(deps.os, process.env, resolveExecutable);

  async function loadConfig(authFile: string): Promise<AutoConfig | null> {
    try {
      return await new AutoConfigStore(authFile).load();
    } catch {
      return null;
    }
  }

  function healChooser(): AccountChooser {
    const chooser = deps.chooser ?? createDefaultLauncherDeps().chooser;
    if (chooser === undefined) throw new UserFacingError(NO_CHOOSER_MESSAGE);
    return chooser;
  }

  async function service(): Promise<{
    guard: GuardService;
    paths: ReturnType<typeof runtime.context>["paths"];
  }> {
    const { paths } = runtime.context();
    const config = await loadConfig(paths.autoConfigFile);
    const stamp = (line: string): void => io.out(`[${clock.now().toISOString()}] ${line}`);
    const notifier =
      deps.notifier ??
      createNotifier({
        runner: commands,
        resolveExecutable,
        settings: resolveNotifySettings(config?.notify),
        ...(osChannel === undefined ? {} : { os: osChannel }),
        writeTerminal: deps.writeTerminal === undefined ? stderrTerminalWriter() : deps.writeTerminal,
        log: stamp,
      });
    return { guard: new GuardService({ paths, clock, notifier, log: stamp }), paths };
  }

  /**
   * Watchdog of the auto job (see `watchdog.ts`). Skipped when the auto job is not installed. It must never take
   * the guard down, so any failure is swallowed after being logged.
   */
  async function watchAuto(
    guardService: GuardService,
    paths: ReturnType<typeof runtime.context>["paths"],
    log: (line: string) => void,
    limitSeconds?: number,
  ): Promise<WatchdogReport | null> {
    const uid = deps.uid ?? process.getuid?.() ?? (platform === Platform.Linux ? 0 : undefined);
    if (uid === undefined) return null;
    try {
      const plistExists = await fileExists(installedMarkerFile(paths, platform, ScheduledJob.Auto));
      if (!plistExists && limitSeconds === undefined) return null;
      const config = (await loadConfig(paths.autoConfigFile)) ?? defaultAutoConfig();
      return await runWatchdog({
        paths,
        clock,
        commands,
        resolveExecutable,
        config,
        ...(osChannel === undefined ? {} : { os: osChannel }),
        uid,
        platform,
        plistExists,
        sleep: deps.sleep ?? realSleep,
        log,
        ...(limitSeconds === undefined ? {} : { limitSeconds }),
      });
    } catch {
      log("watchdog: could not finish the check of the auto job.");
      return null;
    } finally {
      void guardService;
    }
  }

  const guard = program
    .command("guard")
    .description(
      "Claude Code guard: checks new versions without an LLM, pauses swapping if something broke, tries to fix itself.",
    );

  guard
    .command("check")
    .description(
      "Checks the Claude Code binaries (PATH and VS Code extension, including the ~/.vscode-server one on Linux and WSL2), without an LLM. An already verified version returns quickly.",
    )
    .option("--force", "redo the check of all versions, including the ones already verified")
    .option("--no-heal", "do not start self-heal after pausing")
    .option("--json", "stable JSON output")
    .action(async (options: { force?: boolean; heal: boolean; json?: boolean }) => {
      try {
        const { guard: guardService, paths } = await service();
        const stamp = (line: string): void => {
          if (options.json !== true) io.out(`[${clock.now().toISOString()}] ${line}`);
        };
        await watchAuto(guardService, paths, stamp);
        const report = await runGuardCheck(
          {
            service: guardService,
            clock,
            discover: () =>
              discoverBinaries({
                commands,
                resolveExecutable,
                extensionsDir,
                extensionsDirs,
                fileExists,
                ...(deps.listDirectory === undefined ? {} : { listDirectory: deps.listDirectory }),
                ...(deps.resolvePath === undefined ? {} : { resolvePath: deps.resolvePath }),
              }),
            platform,
            scan: deps.scan ?? scanBinaryForMarks,
            lab:
              deps.lab ??
              new ScriptLabRunner({
                platform,
                nodePath,
                baseEnv: { PATH: env.PATH, HOME: env.CCA_USER_HOME ?? homedir() },
              }),
            log: stamp,
            willHeal: options.heal,
          },
          { force: options.force === true },
        );
        await recordRouterCheck(guardService, paths, stamp);
        let healMessage: string | null = null;
        const state = await guardService.store.load();
        if (options.heal && state.paused !== null && state.paused.version !== null) {
          const healed = await healOnce({
            paths,
            clock,
            service: guardService,
            commands,
            launcher: deps.launcher ?? realDetachedLauncher,
            chooser: healChooser(),
            repoRoot,
            worktreeRoot: deps.worktreeRoot ?? join(repoRoot, "..", "claude-accounts-wt"),
            nodePath,
            mainScript,
            log: stamp,
          });
          healMessage = healed.message;
        }
        if (options.json === true) {
          io.out(
            JSON.stringify(
              { version: 1, ...report, paused: (await guardService.store.load()).paused, heal: healMessage },
              null,
              JSON_INDENT,
            ),
          );
        } else {
          printReport(report, healMessage);
        }
        setExitCode(report.ok ? 0 : 1);
      } catch (error) {
        failCommand(
          { io, setExitCode },
          options.json === true,
          error,
          "the guard could not finish the check",
          1,
        );
      }
    });

  guard
    .command("watchdog")
    .description(
      "Looks at the auto job from outside: if it stopped, hung or does not measure, restarts it and tells the assistant once.",
    )
    .option("--limit-seconds <n>", "silence limit in seconds (default: the monitor's gap limit); for tests")
    .option("--json", "stable JSON output")
    .action(async (options: { limitSeconds?: string; json?: boolean }) => {
      const { guard: guardService, paths } = await service();
      const limit = options.limitSeconds === undefined ? undefined : Number(options.limitSeconds);
      if (limit !== undefined && !(limit > 0)) {
        failCommand(
          { io, setExitCode },
          options.json === true,
          new UserFacingError("--limit-seconds must be a positive number", ErrorCode.InvalidValue),
          "",
          1,
        );
        return;
      }
      const stamp = (line: string): void => {
        if (options.json !== true) io.out(`[${clock.now().toISOString()}] ${line}`);
      };
      const report = await watchAuto(guardService, paths, stamp, limit);
      if (report === null) {
        io.out(
          options.json === true
            ? JSON.stringify({ version: 1, watched: false })
            : "The auto job is not installed; nothing to watch.",
        );
        return;
      }
      if (options.json === true) {
        io.out(JSON.stringify({ version: 1, watched: true, ...report }, null, JSON_INDENT));
      } else if (report.skipped) {
        io.out("Skipped: the previous watchdog run was too long ago; judging on the next one.");
      } else if (report.verdict === "healthy") {
        io.out("Auto job: healthy.");
      } else {
        io.out(
          `Auto job: ${report.verdict}${report.assessment?.silentSeconds == null ? "" : ` (silent for ${describeSilence(report.assessment.silentSeconds)})`}.`,
        );
        if (report.restart !== null)
          io.out(
            `Restart: ${report.restart.ok ? "done" : "failed"} (${report.restart.how}); ticking again: ${report.back === null ? "n/a" : report.back ? "yes" : "not yet"}.`,
          );
        if (report.alert !== null)
          io.out(
            `Alert "${report.alert}": ${report.alertChannel === null ? "could not be sent" : `sent (${report.alertChannel})`}.`,
          );
      }
      setExitCode(report.verdict === "healthy" || report.skipped ? 0 : 1);
    });

  /** Checks that only make sense on macOS, skipped on the other platform (ids, for the status line). */
  function skippedChecks(forPlatform: PlatformName): readonly string[] {
    if (forPlatform !== Platform.Linux) return [];
    const applicable = new Set(marksFor(forPlatform).map((mark) => mark.id));
    const marks = STATIC_MARKS.filter((mark) => !applicable.has(mark.id)).map((mark) => mark.id);
    const labs = LAB_SCRIPTS.filter(
      (lab) => lab.platforms !== undefined && !lab.platforms.includes(forPlatform),
    ).map((lab) => basename(lab.file, ".js"));
    return [...marks, ...labs];
  }

  /** Check of the local router: saved in guard.json and noted in the log; a failure does NOT pause swapping. */
  async function recordRouterCheck(
    guardService: GuardService,
    paths: ReturnType<typeof runtime.context>["paths"],
    log: (line: string) => void,
  ): Promise<void> {
    try {
      const result = await checkRouter(paths, deps.routerProbe ?? fetchRouterHealth, clock.now());
      if (result === null) return;
      const latest = await guardService.store.load();
      await guardService.store.save({ ...latest, router: result });
      if (!result.ok)
        log(`Warning: router problem (${result.detail}). Swapping of Claude accounts continues.`);
    } catch {
      // Optional: a failure here never takes the guard down.
    }
  }

  function printReport(report: CheckReport, healMessage: string | null): void {
    if (report.versions.length === 0) io.out("No Claude Code binary found; nothing to check.");
    for (const item of report.versions) {
      const label: Record<string, string> = {
        [VersionStatus.VerifiedBefore]: "verified before",
        [VersionStatus.Verified]: "verified now: ok",
        [VersionStatus.Failed]: `FAILED now (${item.failure ?? "?"})`,
        [VersionStatus.FailedBefore]: `failed before (${item.failure ?? "?"}); use --force to redo`,
      };
      io.out(`Claude Code ${item.version} (${item.source}): ${label[item.status] ?? item.status}`);
      if (item.status === VersionStatus.Failed && item.diagnostic !== null) io.out(`  ${item.diagnostic}`);
    }
    if (healMessage !== null) io.out(healMessage);
  }

  guard
    .command("status")
    .description("Shows the verified versions, whether swapping is paused and why.")
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      const { guard: guardService } = await service();
      const state = await guardService.store.load();
      const skipped = skippedChecks(platform);
      if (options.json === true) {
        io.out(
          JSON.stringify(
            skipped.length === 0 ? state : { ...state, platform, skippedChecks: skipped },
            null,
            JSON_INDENT,
          ),
        );
        return;
      }
      if (skipped.length > 0) {
        io.out(
          `Platform: Linux. Skipped here, because they are specific to the macOS Keychain: ${skipped.join(", ")}. Claude Code keeps its login in ~/.claude/.credentials.json, which the other checks and labs exercise.`,
        );
      }
      io.out(
        state.paused === null
          ? "Auto-swap: FREE (the guard has not paused it)."
          : `Auto-swap: PAUSED by the guard since ${state.paused.at} (${state.paused.reason}${state.paused.version === null ? "" : `, Claude Code ${state.paused.version}`}).`,
      );
      if (state.paused !== null) io.out(`  ${state.paused.detail}`);
      const health = assessGuard(state, clock.now());
      if (health.stale) {
        io.out(
          `WARNING: the guard itself has been silent for ${describeSilence(health.silentSeconds ?? 0)}; the auto job is unwatched.`,
        );
      }
      io.out(
        state.lastCheck === null
          ? "Last check: never ran."
          : `Last check: ${state.lastCheck.at}, ${state.lastCheck.ok ? "passed" : "did NOT pass"} (${state.lastCheck.versions.join(", ") || "no binaries"}).`,
      );
      for (const [version, entry] of Object.entries(state.verified)) {
        io.out(`  ${version}: ${entry.ok ? "ok" : `failed (${entry.failure ?? "?"})`} at ${entry.at}`);
      }
      if (state.router != null) {
        io.out(
          `Local router: ${state.router.ok ? "ok" : "PROBLEM"} at ${state.router.at} (${state.router.detail}). It does not pause swapping of Claude accounts.`,
        );
      }
      if (state.healed.length > 0) io.out(`Self-heal already attempted for: ${state.healed.join(", ")}.`);
    });

  guard
    .command("resume")
    .description("Resumes paused auto-swap, only if the last check passed.")
    .action(async () => {
      const { guard: guardService } = await service();
      const result = await guardService.resume();
      (result.ok ? io.out : io.err)(result.message);
      setExitCode(result.ok ? 0 : 1);
    });

  guard
    .command("heal")
    .description("Starts the self-heal session in the background (only while paused, once per version).")
    .action(async () => {
      const { guard: guardService, paths } = await service();
      const result = await healOnce({
        paths,
        clock,
        service: guardService,
        commands,
        launcher: deps.launcher ?? realDetachedLauncher,
        chooser: healChooser(),
        repoRoot,
        worktreeRoot: deps.worktreeRoot ?? join(repoRoot, "..", "claude-accounts-wt"),
        nodePath,
        mainScript,
        log: (line) => io.out(line),
      });
      (result.started ? io.out : io.err)(result.message);
      setExitCode(result.started ? 0 : 1);
    });

  guard
    .command("notify")
    .description(
      "Sends a short notification through the WhatsApp Agent Assistant, or the terminal and log when it is unavailable (used by the self-heal session).",
    )
    .requiredOption("--text <text>", "notification text, in English, without secrets")
    .action(async (options: { text: string }) => {
      const { guard: guardService } = await service();
      const sent = await guardService.notify(options.text);
      setExitCode(sent ? 0 : 1);
    });

  async function scheduleContext(): Promise<GuardScheduleContext> {
    const { paths } = runtime.context();
    const extraEnv = scheduledEnv(env);
    const uid = deps.uid ?? process.getuid?.();
    if (uid === undefined && platform === Platform.Macos) {
      throw new UserFacingError("could not determine your uid for launchctl");
    }
    return {
      commands,
      platform,
      unitDir: paths.systemdUserDir,
      plistFile: deps.launchAgentFile ?? paths.guardLaunchAgentFile,
      nodePath,
      mainScript,
      logFile: paths.guardLogFile,
      uid: uid ?? 0,
      extraEnv,
      resolveExecutable,
      fileExists,
      extensionsDir,
      extensionsDirs,
      resolvePath: deps.resolvePath ?? realpath,
    };
  }

  guard
    .command("install-schedule")
    .description(
      "Schedules the guard (a launchd agent on macOS, systemd user units on Linux and WSL2): at login, every few minutes and when the claude binary or a VS Code extensions folder changes.",
    )
    .option("--json", "stable JSON output; a failure is an error envelope")
    .action(async (options: { json?: boolean }) => {
      try {
        const { paths } = runtime.context();
        const config = await loadConfig(paths.autoConfigFile);
        const result = await installGuardSchedule(await scheduleContext(), {
          claudeProgram: deps.claudeCommand ?? "claude",
          notifyProgram: config?.notify?.command?.[0] ?? null,
          optionalPrograms: config?.notify?.command === undefined ? [WA_PROGRAM] : [],
        });
        if (options.json === true) {
          reportScheduleJson({ io, setExitCode }, result.ok, result.messages);
          return;
        }
        for (const message of result.messages) (result.ok ? io.out : io.err)(message);
        setExitCode(result.ok ? 0 : 1);
      } catch (error) {
        failCommand({ io, setExitCode }, options.json === true, error, "could not schedule the guard", 1);
      }
    });

  guard
    .command("uninstall-schedule")
    .description("Stops and removes the guard schedule (launchd agent or systemd units).")
    .option("--json", "stable JSON output; a failure is an error envelope")
    .action(async (options: { json?: boolean }) => {
      try {
        const result = await uninstallGuardSchedule(await scheduleContext());
        if (options.json === true) {
          reportScheduleJson({ io, setExitCode }, true, result.messages);
          return;
        }
        for (const message of result.messages) io.out(message);
      } catch (error) {
        failCommand({ io, setExitCode }, options.json === true, error, "could not unschedule the guard", 1);
      }
    });
}
