import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Command, Option } from "commander";
import {
  type AutoConfig,
  AutoConfigStore,
  BURN_EXPIRING_ENV,
  burnExpiringFromEnv,
  DEFAULT_BURN_EXPIRING,
  DEFAULT_CEILING_PERCENT,
  DEFAULT_CHECK_MAX_SECONDS,
  DEFAULT_CHECK_MIN_SECONDS,
  DEFAULT_EMERGENCY_SLACK_PERCENT,
  DEFAULT_HARVEST_MIN_SLACK_PERCENT,
  DEFAULT_HARVEST_WEEK_HOURS,
  DEFAULT_INACTIVE_MEASURE_SECONDS,
  DEFAULT_MEASURE_LATENCY_SECONDS,
  DEFAULT_MIN_CANDIDATE_SLACK_PERCENT,
  DEFAULT_MIN_DESTINATION_GAIN_PERCENT,
  DEFAULT_MIN_MEASURE_SECONDS,
  DEFAULT_NEAR_RESET_CEILING_PERCENT,
  DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES,
  DEFAULT_NEAR_RESET_WEEK_HOURS,
  DEFAULT_PROJECTION_HORIZON_MINUTES,
  DEFAULT_PROJECTION_LOOKBACK_MINUTES,
  DEFAULT_PROJECTION_MIN_SPAN_MINUTES,
  DEFAULT_PROJECTION_SAFETY_FACTOR,
  DEFAULT_PROJECTION_SHORT_MINUTES,
  DEFAULT_SAFETY_MARGIN_PERCENT,
  DEFAULT_SWAP_PERSIST_MINUTES,
  DEFAULT_THRESHOLD_PERCENT,
  DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE,
  DEFAULT_URGENT_RECENT_WRITE_MS,
  DEFAULT_WAKE_MAX_SESSIONS,
  DEFAULT_WAKE_MODE,
  defaultAutoConfig,
  isUnattendedAllowed,
  WAKE_MODES,
  type WakeMode,
  wakeConfigSchema,
  withEnvOverrides,
} from "../auto/auto-config.js";
import { AutoStateStore } from "../auto/auto-state.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { describeTickStatus, gapLine, recordTick, tickStatus } from "../auto/heartbeat.js";
import { trimLogFile } from "../auto/log-retention.js";
import { RunLock } from "../auto/run-lock.js";
import { SCENARIO_NAMES, type ScenarioName } from "../auto/scenarios.js";
import {
  DEFAULT_INTERVAL_SECONDS,
  executableFinder,
  fileExistsAt,
  installSchedule,
  MIN_INTERVAL_SECONDS,
  type ScheduleContext,
  uninstallSchedule,
} from "../auto/schedule.js";
import {
  formatScenario,
  formatSimulation,
  simulateScenario,
  simulateUnattended,
  simulationJson,
} from "../auto/simulate.js";
import { SWAP_LOCK_WAIT_MS } from "../auto/swap-delivery.js";
import { UnattendedAction } from "../auto/unattended-decision.js";
import {
  detectLimitSignal,
  isCheckDue,
  realSleep,
  runUnattendedCycle,
  type Sleep,
  type UnattendedResult,
} from "../auto/unattended-run.js";
import { Origin, originOfRun } from "../core/origin.js";
import { resolvePaths, searchPathOf } from "../core/paths.js";
import { inspectHint, Platform, platformOf, ScheduledJob } from "../core/platform.js";
import { installedMarkerFile } from "../core/schedule-files.js";
import { systemClock } from "../core/types.js";
import { checkGuardHeartbeat } from "../guard/watchdog.js";
import { AccountSource } from "../integration/account-source.js";
import {
  AutoAction,
  type AutoDecision,
  DEFAULT_SWITCH_THRESHOLD_PERCENT,
  decideAuto,
} from "../integration/auto-decision.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE } from "../meter/time.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { raiseAlarm } from "../notify/alarm.js";
import { alarmRouteOf } from "../notify/alarm-route.js";
import { stderrTerminalWriter } from "../notify/fallback-notifier.js";
import type { Notifier } from "../notify/notifier.js";
import { osChannelFor } from "../notify/os-real.js";
import { describeNotifyConfig } from "../notify/status.js";
import { WA_PROGRAM } from "../notify/whatsapp-notifier.js";
import { PolicyStore } from "../policy/policy-store.js";
import { RESERVATION_HOLDERS, ReservationStore } from "../registry/reservations.js";
import { UserFacingError } from "../registry/user-error.js";
import { SwapOutcome } from "../swap/constants.js";
import type { WakeLauncher } from "../wake/detached-launcher.js";
import { recordClientSession } from "../wake/record.js";
import { createSwapRuntime, type LiveFlags, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;
const MAX_PERCENT = 100;
const NOT_AUTHORIZED = "not-authorized";
const NOT_AUTHORIZED_MESSAGE =
  "unattended auto-swap is not authorized (auto.json missing or turned off). To authorize: cca auto enable. Nothing was done.";

export interface AutoCliDeps extends SwapCliDeps {
  /** `claude -p /usage` process (only with `--measure`). Default: the real one. */
  readonly meterRunner?: ProcessRunner;
  readonly timeZone?: string;
  readonly cwd?: string;
  /** External programs (`ps`, `lsof`, `launchctl` or `systemctl`, notification). Default: the real ones; tests inject a fake. */
  readonly commandRunner?: CommandRunner;
  /** Tests only: replaces the sending of the auto-swap notification. */
  readonly notifier?: Notifier;
  /** Tests only: replaces the detached `claude --resume` used to wake stopped sessions. */
  readonly wakeLauncher?: WakeLauncher;
  /** Terminal for the fallback notification. Default: stderr when it is a terminal, else none. */
  readonly writeTerminal?: ((text: string) => void) | null;
  /** Tests only: wait between attempts of a swap refused because of a recent write. Default: real `setTimeout`. */
  readonly sleep?: Sleep;
  /** macOS: path of the schedule's `.plist`. Default: `~/Library/LaunchAgents/com.claude-accounts.auto.plist`. */
  readonly launchAgentFile?: string;
  /** `dist/cli/main.js` script written into the schedule. */
  readonly mainScript?: string;
  /** Node written into the schedule. Default: `process.execPath`. */
  readonly nodePath?: string;
  readonly uid?: number;
  /** Finds `claude`, `wa` and a custom notification program. Default: searches the PATH. */
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly fileExists?: (file: string) => Promise<boolean>;
}

/** Numeric smart-swap parameter (see docs/SMART-SWAP.md) that `enable` accepts. */
interface SmartSwapParameter {
  readonly flag: string;
  readonly description: string;
  readonly key:
    | "nearResetFiveHourMinutes"
    | "nearResetWeekHours"
    | "nearResetCeilingPercent"
    | "minCandidateSlackPercent"
    | "projectionHorizonMinutes"
    | "projectionLookbackMinutes"
    | "harvestWeekHours"
    | "harvestMinSlackPercent"
    | "ceilingPercent"
    | "safetyMarginPercent"
    | "projectionShortMinutes"
    | "projectionMinSpanMinutes"
    | "projectionSafetyFactor"
    | "checkMinSeconds"
    | "checkMaxSeconds"
    | "minMeasureSeconds"
    | "measureLatencySeconds"
    | "weekPerFiveHourPoint"
    | "fiveHourRenewalMinutes"
    | "minDestinationGainPercent"
    | "emergencySlackPercent"
    | "inactiveMeasureSeconds"
    | "swapPersistMinutes"
    | "swapRetryInitialMs"
    | "swapRetryMaxMs"
    | "urgentRecentWriteMs"
    | "runLockWaitSeconds"
    | "swapSlowNotifySeconds"
    | "unknownLoadPercentPerMinute";
  readonly min: number;
  /** null = no ceiling (minutes and hours). */
  readonly max: number | null;
}

const SMART_SWAP_PARAMETERS: readonly SmartSwapParameter[] = [
  {
    flag: "--near-reset-5h-min <minutes>",
    description:
      "a 5 h window reset within this many minutes counts as near: stay on the active account up to the ceiling",
    key: "nearResetFiveHourMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--near-reset-week-h <hours>",
    description:
      "a weekly reset within this many hours counts as near: stay on the active account up to the ceiling",
    key: "nearResetWeekHours",
    min: 0,
    max: null,
  },
  {
    flag: "--near-reset-ceiling <percent>",
    description: "with a reset near, how far (in %) to stay on the active account",
    key: "nearResetCeilingPercent",
    min: 1,
    max: MAX_PERCENT,
  },
  {
    flag: "--min-candidate-slack <percent>",
    description: "minimum headroom (in %) for an account to be a destination",
    key: "minCandidateSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--projection-horizon-min <minutes>",
    description: "horizon (min) of the active account's usage projection",
    key: "projectionHorizonMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-lookback-min <minutes>",
    description: "how much of the history (min) goes into the usage pace",
    key: "projectionLookbackMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--harvest-week-h <hours>",
    description:
      "another account's week resetting within this many hours makes it worth harvesting its leftover first",
    key: "harvestWeekHours",
    min: 0,
    max: null,
  },
  {
    flag: "--harvest-min-slack <percent>",
    description: "minimum leftover (in %) of the week about to reset for the harvest to be worth it",
    key: "harvestMinSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--ceiling <percent>",
    description:
      "any window of the active account at or above this (in %) is an immediate exit, whatever the threshold",
    key: "ceilingPercent",
    min: 1,
    max: MAX_PERCENT,
  },
  {
    flag: "--safety-margin <percent>",
    description: "the projection leaves when it reaches 100 minus this margin (in %) inside the horizon",
    key: "safetyMarginPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--projection-short-min <minutes>",
    description: "recent window (min) whose usage slope counts as the short-term rate",
    key: "projectionShortMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-min-span-min <minutes>",
    description: "shortest span (min) a usage rate is measured over; closer points are not trusted",
    key: "projectionMinSpanMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-safety-factor <factor>",
    description:
      "multiplier on the measured usage rate, for agents that start between measurements (1 = none)",
    key: "projectionSafetyFactor",
    min: 1,
    max: null,
  },
  {
    flag: "--check-min-seconds <seconds>",
    description: "shortest wait between checks while usage is high or near an exit",
    key: "checkMinSeconds",
    min: 5,
    max: null,
  },
  {
    flag: "--check-max-seconds <seconds>",
    description: "longest wait between checks while the account is idle",
    key: "checkMaxSeconds",
    min: 5,
    max: null,
  },
  {
    flag: "--measure-latency-seconds <seconds>",
    description:
      "how long one measurement of the active account takes, at most: the floor of the check interval and the lead of the projection",
    key: "measureLatencySeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--inactive-measure-seconds <seconds>",
    description:
      "accounts other than the active one are measured for real only when their numbers are older than this (s); the rest of the time the cache answers",
    key: "inactiveMeasureSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--min-destination-gain <points>",
    description:
      "a destination above the threshold must be at least this many points lighter than the active account (stops ping-pong)",
    key: "minDestinationGainPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--emergency-slack <percent>",
    description:
      "headroom (in %) a destination needs when the active account is blocked, at 99% or about to overflow",
    key: "emergencySlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--week-per-five-hour-point <points>",
    description:
      "effective slack: week points that one 5 h point costs (learned per account from the history when it is long enough)",
    key: "weekPerFiveHourPoint",
    min: 0.001,
    max: null,
  },
  {
    flag: "--five-hour-renewal-min <minutes>",
    description: "effective slack: a 5 h window resetting within this many minutes counts as renewed",
    key: "fiveHourRenewalMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--min-measure-seconds <seconds>",
    description: "minimum time between two real measurements (a due check closer than this reuses the cache)",
    key: "minMeasureSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--unknown-load-pp-min <points>",
    description:
      "pace (points per minute of the candidate's 5 h window) assumed for a destination when no load is known and sessions are open (0 = no floor)",
    key: "unknownLoadPercentPerMinute",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-persist-min <minutes>",
    description:
      "an urgent swap keeps retrying for this long (min) before it is left to the next run (0 = few attempts only)",
    key: "swapPersistMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-retry-initial-ms <ms>",
    description: "first wait (ms) between attempts of a persistent swap; it grows by half each time",
    key: "swapRetryInitialMs",
    min: 100,
    max: null,
  },
  {
    flag: "--swap-retry-max-ms <ms>",
    description: "longest wait (ms) between attempts of a persistent swap",
    key: "swapRetryMaxMs",
    min: 100,
    max: null,
  },
  {
    flag: "--urgent-recent-write-ms <ms>",
    description: "recent-write window (ms) of an urgent swap (the strict 10 s window stays for the others)",
    key: "urgentRecentWriteMs",
    min: 0,
    max: null,
  },
  {
    flag: "--run-lock-wait-seconds <seconds>",
    description: "how long (s) a run that lost the single-flight lock waits for the run that holds it",
    key: "runLockWaitSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-slow-notify-seconds <seconds>",
    description: "an urgent swap that needed at least this many seconds is mentioned in the notification",
    key: "swapSlowNotifySeconds",
    min: 0,
    max: null,
  },
];

/** The scheduled run holds this lock while it measures: one measurement at a time, however many ticks overlap. */
const MEASURE_LOCK_FILE = "auto-measure.lock";
/** A scheduled run stays and measures again by itself for at most this long; the next tick starts a new burst. */
const BURST_MAX_MS = 10 * 60_000;
/** A lock this much older than the longest burst is taken over even if its pid is alive. */
const BURST_LOCK_MARGIN_MS = 60_000;
/** The job fires every minute: waits up to this long stay in the process, longer ones are left to the next tick. */
const BURST_STAY_MAX_SECONDS = 45;

interface AutoOptions extends LiveFlags {
  folder?: string;
  threshold: string;
  holder?: string;
  measure?: boolean;
  apply?: boolean;
  unattended?: boolean;
  fresh?: boolean;
  limitHit?: boolean;
  scheduled?: boolean;
  /** Set by `cca limit-hit` (never a flag of `cca auto`): the run was asked for by an external client. */
  client?: boolean;
  json?: boolean;
  recentWindowMs?: string;
}

/** What one unattended run came to, before anything is printed (shared by `cca auto --unattended` and `cca limit-hit`). */
type UnattendedRun =
  | { readonly kind: "unauthorized" }
  | { readonly kind: "config-error"; readonly message: string }
  | { readonly kind: "not-due" }
  | { readonly kind: "done"; readonly result: UnattendedResult };

/**
 * `cca auto`: decides, based on measured usage and the policy, whether the account active in the slot should be
 * swapped, shows the plan and records the decision in `events.jsonl`. Without `--apply` it never swaps anything.
 * With `--apply` it calls the swap and inherits the same requirements (`--live` + interactive confirmation for the
 * real slot).
 *
 * With nobody present: `--apply --unattended` (requires `cca auto enable`) and the `install-schedule` schedule.
 */
export function registerAutoCommands(program: Command, deps: AutoCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode } = runtime;
  const clock = deps.clock ?? systemClock;
  const platform = deps.platform ?? platformOf();

  const auto = program
    .command("auto")
    .description(
      "Decides whether the slot's active account should be swapped (measured usage + policy) and shows the plan; --apply swaps.",
    )
    .option("--folder <path>", "working folder for the policy (default: the current one)")
    .option(
      "--threshold <percent>",
      "swap when the 5 h window goes past this (or is blocked)",
      String(DEFAULT_SWITCH_THRESHOLD_PERCENT),
    )
    .addOption(
      new Option(
        "--holder <holder>",
        "who is deciding (its own reservation does not count against it)",
      ).choices(RESERVATION_HOLDERS),
    )
    .option(
      "--measure",
      "measure usage now (runs `claude -p /usage` per account); without it, only the cache and files are used",
    )
    .option("--apply", "performs the proposed swap (requires --live and confirmation on the real slot)")
    .option("--recent-window-ms <ms>", "window (ms) of recent slot writes that blocks the swap")
    .option("--live", "confirms this is the real account and you are present (only applies with --apply)")
    .option(
      "--unattended",
      "unattended auto-swap rule (auto.json); with --apply it only applies if `cca auto enable` was run",
    )
    .option("--fresh", "measure again ignoring the 5 min cache")
    .option(
      "--limit-hit",
      "Claude Code just reported a limit (used by the limit hook): measures fresh and any exit skips the minimum interval between swaps",
    )
    .option(
      "--scheduled",
      "run of the schedule (launchd or systemd): exits at once until the adaptive check interval is due",
    )
    .option("--json", "stable JSON output")
    .action(async (options: AutoOptions) => {
      if (options.unattended === true) {
        await runUnattended(options);
        return;
      }
      const threshold = Number(options.threshold);
      if (!Number.isFinite(threshold) || threshold <= 0 || threshold > MAX_PERCENT) {
        io.err("the threshold must be a percentage between 1 and 100");
        setExitCode(2);
        return;
      }
      const { paths, swapper, touchesReal } = runtime.context(
        options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
      );
      const folder = resolve(deps.cwd ?? process.cwd(), options.folder ?? ".");
      const snapshot = await new AccountSource(paths).load();
      const blocked = new Set(
        snapshot.views.filter((view) => !view.runnableNow).map((view) => view.account.id),
      );
      const meter = createDefaultMeter({
        paths,
        clock,
        runner: deps.meterRunner ?? realProcessRunner,
        claudeCommand: deps.claudeCommand ?? "claude",
        timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
        commandApplies: (account) => !blocked.has(account.id),
      });
      const measurable = snapshot.views.filter(isAnthropicMeasurable).map((view) => view.account);
      const readings = await meter.measure(measurable, {
        live: options.measure === true,
        identity: snapshot.liveHashes,
      });
      const { policy } = await new PolicyStore(paths.policyFile).load();
      const decision = decideAuto({
        folder,
        thresholdPercent: threshold,
        views: snapshot.views,
        activeAccountId: snapshot.state.activeAccountId,
        usage: new Map(readings.map((reading) => [reading.accountId, reading.sample])),
        policy,
        reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
        clock,
        userHome: paths.userHome,
        ...(options.holder === undefined ? {} : { holder: options.holder }),
        ...(deps.timeZone === undefined ? {} : { timeZone: deps.timeZone }),
      });
      const wantsApply =
        options.apply === true && decision.action === AutoAction.Swap && decision.to !== null;
      const events = new EventLog(paths.eventsFile);
      await events.append(
        eventOf(clock.now(), EventType.AutoDecision, decision, folder, decision.action, wantsApply),
      );

      const swapTo = decision.action === AutoAction.Swap ? decision.to : null;
      const plan = swapTo === null ? null : await swapper.plan(swapTo);
      if (options.json !== true) {
        io.out(decision.message);
        for (const entry of decision.excluded) io.out(`  excluded: ${entry.accountId}. ${entry.reason}`);
        for (const line of plan?.plan ?? []) io.out(`  ${line.step}. ${line.text}`);
        for (const message of plan?.messages ?? []) io.out(message);
        if (swapTo !== null && options.apply !== true) {
          io.out(
            "Nothing was swapped. To perform it, run again with --apply (and --live, with you present).",
          );
        }
      }
      if (plan !== null && plan.outcome === SwapOutcome.Refused) {
        // The plan was refused (e.g. an item vanished from the vault): there is nothing to apply.
        io.err(plan.messages.join(" "));
        setExitCode(1);
        return;
      }
      let outcome: string | null = null;
      let journalId: string | null = null;
      if (wantsApply && swapTo !== null) {
        if (await runtime.authorize(touchesReal, options, "swaps the active account")) {
          // Queue briefly behind another swap (a scheduled run or a hook) instead of refusing at once.
          const report = await swapper.swap(swapTo, { waitMs: SWAP_LOCK_WAIT_MS, origin: Origin.ManualAuto });
          outcome = report.outcome;
          journalId = report.journalId;
          if (options.json !== true) runtime.show(report);
          else setExitCode(report.outcome === SwapOutcome.Committed ? 0 : 1);
        } else {
          outcome = NOT_AUTHORIZED;
        }
        await events.append({
          ...eventOf(clock.now(), EventType.AutoSwap, decision, folder, outcome, true),
          journalId,
        });
      }
      if (options.json === true) {
        io.out(
          JSON.stringify(
            {
              version: 1,
              folder,
              decision,
              plan: plan?.plan ?? null,
              applied: wantsApply,
              outcome,
              journalId,
            },
            null,
            JSON_INDENT,
          ),
        );
      }
    });

  const commands = deps.commandRunner ?? realCommandRunner;
  const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(deps.env));
  /** The environment as a plain map: `CcaEnv` lists only the paths variables, and cca also reads CCA_AUTO_BURN_EXPIRING. */
  const env = (): Readonly<Record<string, string | undefined>> =>
    (deps.env ?? process.env) as Readonly<Record<string, string | undefined>>;
  const osChannel = osChannelFor(deps.os, process.env, resolveExecutable);
  const configStore = (): AutoConfigStore => new AutoConfigStore(runtime.context().paths.autoConfigFile);

  /**
   * Runs the unattended machinery (authorization, minimum interval, run lock, swap, wake) and reports what happened.
   * A scheduled run takes the measurement lock, so only one measurement happens at a time; while the pace asks for
   * a wait shorter than a launchd tick it stays and measures again by itself (a burst), because a job that fires
   * every minute could not go faster than that.
   */
  async function performUnattended(
    options: AutoOptions,
    logOverride?: (line: string) => void,
  ): Promise<UnattendedRun> {
    const forced = options.fresh === true || options.limitHit === true;
    if (options.scheduled !== true || forced) return performCycle(options, logOverride, false);
    const { paths } = runtime.context(
      options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
    );
    const lock = new RunLock({
      file: join(paths.home, MEASURE_LOCK_FILE),
      clock,
      staleMs: BURST_MAX_MS + BURST_LOCK_MARGIN_MS,
    });
    const handle = await lock.tryAcquire("scheduled");
    // Another run is measuring: this one has nothing to add.
    if (handle === null) return { kind: "not-due" };
    const sleep = deps.sleep ?? realSleep;
    const startedAt = clock.now().getTime();
    try {
      let run = await performCycle(options, logOverride, false);
      while (run.kind === "done" && run.result.nextCheck !== null) {
        const waitMs = Date.parse(run.result.nextCheck.at) - clock.now().getTime();
        if (run.result.nextCheck.seconds > BURST_STAY_MAX_SECONDS) break;
        if (clock.now().getTime() + Math.max(0, waitMs) - startedAt > BURST_MAX_MS) break;
        await sleep(Math.max(0, waitMs));
        run = await performCycle(options, logOverride, true);
      }
      return run;
    } finally {
      await handle.release();
    }
  }

  async function performCycle(
    options: AutoOptions,
    logOverride: ((line: string) => void) | undefined,
    inBurst: boolean,
  ): Promise<UnattendedRun> {
    const { paths, swapper } = runtime.context(
      options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
    );
    let config: AutoConfig | null;
    try {
      config = await new AutoConfigStore(paths.autoConfigFile).load();
    } catch (error) {
      return {
        kind: "config-error",
        message: error instanceof UserFacingError ? error.message : "could not read auto.json",
      };
    }
    const apply = options.apply === true;
    if (apply && !isUnattendedAllowed(config)) return { kind: "unauthorized" };
    const origin = originOfRun(options);
    const stamp =
      logOverride ?? ((line: string): void => io.out(`[${clock.now().toISOString()}] [${origin}] ${line}`));
    const forced = options.fresh === true || options.limitHit === true;
    const due = {
      paths,
      config: withEnvOverrides(config ?? defaultAutoConfig(), env()),
      clock,
      meterRunner: deps.meterRunner ?? realProcessRunner,
      claudeCommand: deps.claudeCommand ?? "claude",
      timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
    };
    // launchd never rotates the redirected log: the scheduled run keeps it bounded.
    if (options.scheduled === true && !inBurst) await trimLogFile(paths.autoLogFile);
    if (options.scheduled === true && !inBurst) {
      // Heartbeat: every tick, due or not, so a silent stretch leaves a trace (event and log line).
      try {
        const gap = await recordTick(paths, due.config, clock.now());
        if (gap !== null) {
          stamp(gapLine(gap));
          // Nothing was measured or swapped in the silence: an account may have overflowed meanwhile. Tell once, now that it is back.
          await raiseAlarm({
            runner: commands,
            resolveExecutable,
            sessionId: due.config.alarmSessionId,
            route: alarmRouteOf(due.config.notify, osChannel),
            text: `ALARM cca: ${gapLine(gap)} The active account may have reached its limit meanwhile; check cca_status and the job (${inspectHint(platform, ScheduledJob.Auto)}).`,
          });
        }
      } catch {
        // The heartbeat is a diagnostic aid: failing to write it must never stop a swap.
      }
    }
    // The guard watches this job; this job watches the guard's heartbeat, so neither is unwatched.
    if (options.scheduled === true && !inBurst) {
      try {
        const uid = deps.uid ?? process.getuid?.();
        if (uid !== undefined) {
          await checkGuardHeartbeat({
            paths,
            clock,
            commands,
            resolveExecutable,
            config: due.config,
            ...(osChannel === undefined ? {} : { os: osChannel }),
            uid,
            platform,
            guardPlistExists: await fileExistsAt(installedMarkerFile(paths, platform, ScheduledJob.Guard)),
            log: stamp,
          });
        }
      } catch {
        // A diagnostic aid: never stops a swap.
      }
    }
    // A limit record in a session transcript is a concrete overflow: it makes the run due at once and urgent.
    const limitSignal =
      options.scheduled === true && !forced
        ? await detectLimitSignal(due, apply)
        : { hit: false, accountId: null, resetsAt: null, window: null };
    if (limitSignal.hit) stamp("A session transcript shows a usage limit; measuring now.");
    if (options.scheduled === true && !forced && !limitSignal.hit && !(await isCheckDue(due))) {
      return { kind: "not-due" };
    }
    const result = await runUnattendedCycle({
      paths,
      config: due.config,
      swapper,
      clock,
      meterRunner: deps.meterRunner ?? realProcessRunner,
      claudeCommand: deps.claudeCommand ?? "claude",
      timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
      commands,
      platform,
      resolveExecutable,
      ...(osChannel === undefined ? {} : { os: osChannel }),
      writeTerminal: deps.writeTerminal === undefined ? stderrTerminalWriter() : deps.writeTerminal,
      ...(deps.notifier === undefined ? {} : { notifier: deps.notifier }),
      ...(deps.wakeLauncher === undefined ? {} : { wakeLauncher: deps.wakeLauncher }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      apply,
      fresh: options.fresh === true,
      limitHit: options.limitHit === true || limitSignal.hit,
      limitAccountId: limitSignal.accountId,
      limitResetsAt: limitSignal.resetsAt,
      limitWindow: limitSignal.window,
      scheduled: options.scheduled === true,
      client: options.client === true,
      log: stamp,
    });
    return { kind: "done", result };
  }

  const FAILED_OUTCOMES: readonly string[] = [SwapOutcome.RolledBack, SwapOutcome.RestoreFailed];

  async function runUnattended(options: AutoOptions): Promise<void> {
    const run = await performUnattended(options);
    if (run.kind === "config-error") {
      io.err(run.message);
      setExitCode(2);
    } else if (run.kind === "unauthorized") {
      io.err(NOT_AUTHORIZED_MESSAGE);
      setExitCode(2);
    } else if (run.kind === "not-due") {
      if (options.json === true) io.out(JSON.stringify({ version: 1, skipped: true }, null, JSON_INDENT));
    } else {
      if (options.json === true) {
        io.out(JSON.stringify({ version: 1, ...run.result }, null, JSON_INDENT));
      }
      setExitCode(run.result.outcome !== null && FAILED_OUTCOMES.includes(run.result.outcome) ? 1 : 0);
    }
  }

  program
    .command("limit-hit")
    .description(
      "For a client that hit a usage limit (for example an assistant running `claude -p`): measures fresh and swaps now if the rules allow. Same as `cca auto --apply --unattended --limit-hit`, with a stable output.",
    )
    .option("--json", "one stable JSON object on one line")
    .option(
      "--session <id>",
      "records this session as stopped (id and current folder only) so it is woken after the swap",
    )
    .action(async (options: { json?: boolean; session?: string }) => {
      const { paths, swapper } = runtime.context();
      if (options.session !== undefined) {
        try {
          await recordClientSession(
            { paths, clock, commands },
            options.session,
            resolve(deps.cwd ?? process.cwd()),
            null,
          );
        } catch {
          // A missed record only means a missed wake: the swap request must go on.
        }
      }
      // Nothing but the final answer goes to stdout, so the output stays parseable.
      const run = await performUnattended(
        {
          threshold: String(DEFAULT_SWITCH_THRESHOLD_PERCENT),
          apply: true,
          unattended: true,
          limitHit: true,
          client: true,
          fresh: true,
        },
        () => undefined,
      );
      let active: string | null = null;
      try {
        await swapper.syncWithSlot();
        active = (await swapper.loadState()).activeAccountId;
      } catch {
        // Unknown active account: reported as null.
      }
      const answer = limitHitAnswer(run, active);
      io.out(options.json === true ? JSON.stringify(answer.body) : answer.body.message);
      setExitCode(answer.exitCode);
    });

  // `auto` options only apply before the subcommand; `enable --threshold` belongs to the subcommand.
  program.enablePositionalOptions();
  auto.enablePositionalOptions();

  const enable = auto
    .command("enable")
    .description("Authorizes auto-swap of the real slot without you present (writes auto.json).")
    .option(
      "--threshold <percent>",
      "threshold of the worst window (5 h or week) for leaving the active account",
    )
    .option("--authorized-by <text>", "who authorized it and where (a record)")
    .option("--burn-expiring", BURN_EXPIRING_HELP)
    .option("--no-burn-expiring", "turn the burn-expiring behaviour off (see --burn-expiring)");
  const smartSwapOptions = SMART_SWAP_PARAMETERS.map((parameter) => ({
    parameter,
    option: new Option(parameter.flag, parameter.description),
  }));
  for (const { option } of smartSwapOptions) enable.addOption(option);
  enable
    .addOption(
      new Option("--wake-mode <mode>", "what to do with sessions a limit stopped, after a swap").choices(
        WAKE_MODES,
      ),
    )
    .option("--wake-prompt <text>", "message sent to a resumed session (wake mode resume)")
    .option("--wake-max-sessions <n>", "sessions handled by one wake run");
  enable.action(
    async (
      options: { threshold?: string; authorizedBy?: string; burnExpiring?: boolean } & Record<
        string,
        unknown
      >,
    ) => {
      const store = configStore();
      let current: AutoConfig;
      try {
        current = (await store.load()) ?? defaultAutoConfig();
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not read auto.json");
        setExitCode(2);
        return;
      }
      let thresholdPercent = current.thresholdPercent;
      if (options.threshold !== undefined) {
        thresholdPercent = Number(options.threshold);
        if (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > MAX_PERCENT) {
          io.err("the threshold must be a percentage between 1 and 100");
          setExitCode(2);
          return;
        }
      }
      const smart: Partial<Record<SmartSwapParameter["key"], number>> = {};
      for (const { parameter, option } of smartSwapOptions) {
        const given = options[option.attributeName()];
        if (typeof given !== "string") continue;
        const value = Number(given);
        const flagName = parameter.flag.split(" ")[0] ?? parameter.flag;
        const aboveMax = parameter.max !== null && value > parameter.max;
        if (given.trim() === "" || !Number.isFinite(value) || value < parameter.min || aboveMax) {
          io.err(
            parameter.max === null
              ? `${flagName} must be a number greater than or equal to ${parameter.min}`
              : `${flagName} must be a number between ${parameter.min} and ${parameter.max}`,
          );
          setExitCode(2);
          return;
        }
        smart[parameter.key] = value;
      }
      const wake = { ...current.wake };
      if (typeof options.wakeMode === "string") wake.mode = options.wakeMode as WakeMode;
      if (typeof options.wakePrompt === "string") wake.prompt = options.wakePrompt;
      if (typeof options.wakeMaxSessions === "string") wake.maxSessions = Number(options.wakeMaxSessions);
      const wakeCheck = wakeConfigSchema.safeParse(wake);
      if (!wakeCheck.success) {
        io.err(
          "the wake options are invalid: --wake-prompt needs 1 to 500 characters and --wake-max-sessions a whole number from 1 to 50",
        );
        setExitCode(2);
        return;
      }
      const merged = { ...current, ...smart };
      if (merged.checkMinSeconds > merged.checkMaxSeconds) {
        io.err("--check-min-seconds must not be greater than --check-max-seconds");
        setExitCode(2);
        return;
      }
      if (merged.swapRetryInitialMs > merged.swapRetryMaxMs) {
        io.err("--swap-retry-initial-ms must not be greater than --swap-retry-max-ms");
        setExitCode(2);
        return;
      }
      const next: AutoConfig = {
        ...current,
        ...smart,
        wake: wakeCheck.data,
        enabled: true,
        unattended: true,
        authorizedBy: options.authorizedBy ?? current.authorizedBy ?? "the user, via cca auto enable",
        authorizedAt: clock.now().toISOString(),
        thresholdPercent,
        burnExpiring: options.burnExpiring ?? current.burnExpiring,
      };
      await store.save(next);
      io.out("Auto-swap turned ON. To turn it off: cca auto disable.");
      io.out(describeConfig(next, env()));
      io.out("Still to do: schedule it with cca auto install-schedule");
    },
  );

  auto
    .command("disable")
    .description("Turns auto-swap off (the parameters stay in auto.json).")
    .action(async () => {
      const store = configStore();
      try {
        const current = await store.load();
        if (current === null) {
          io.out("Auto-swap was already off (there is no auto.json).");
          return;
        }
        await store.save({ ...current, enabled: false, unattended: false });
        io.out("Auto-swap turned OFF. The schedule, if there is one, keeps running but swaps nothing.");
        io.out("To remove the schedule: cca auto uninstall-schedule");
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not read auto.json");
        setExitCode(2);
      }
    });

  auto
    .command("status")
    .description(
      "Shows whether the scheduled monitor is alive: the last tick, the next check and the last measurement.",
    )
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      try {
        const { paths } = runtime.context();
        const config = (await configStore().load()) ?? defaultAutoConfig();
        const state = await new AutoStateStore(paths.autoStateFile).load();
        const now = clock.now();
        const tick = tickStatus(state.lastTickAt, config, now);
        if (options.json === true) {
          io.out(
            JSON.stringify(
              {
                version: 1,
                lastTickAt: state.lastTickAt,
                sinceTickSeconds: tick.sinceTickSeconds,
                silentLimitSeconds: tick.limitSeconds,
                silent: tick.silent,
                nextCheckAt: state.nextCheckAt,
                lastMeasuredAt: state.lastMeasuredAt,
              },
              null,
              JSON_INDENT,
            ),
          );
          return;
        }
        io.out(`Auto-swap: ${config.enabled && config.unattended ? "on" : "off"}.`);
        for (const line of describeTickStatus(tick)) io.out(line);
        io.out(`Next check: ${state.nextCheckAt ?? "not recorded"}.`);
        io.out(`Last real measurement: ${state.lastMeasuredAt ?? "not recorded"}.`);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not read the auto state");
        setExitCode(2);
      }
    });

  auto
    .command("config")
    .description(
      "Shows the authorization and the auto-swap parameters. --burn-expiring / --no-burn-expiring changes only that setting (it never authorizes auto-swap).",
    )
    .option("--json", "stable JSON output")
    .option("--burn-expiring", BURN_EXPIRING_HELP)
    .option("--no-burn-expiring", "turn the burn-expiring behaviour off (see --burn-expiring)")
    .action(async (options: { json?: boolean; burnExpiring?: boolean }) => {
      try {
        const store = configStore();
        let current = await store.load();
        if (options.burnExpiring !== undefined) {
          // Only this setting: enabled/unattended/authorizedBy stay as they are (a fresh file stays unauthorized).
          current = { ...(current ?? defaultAutoConfig()), burnExpiring: options.burnExpiring };
          await store.save(current);
        }
        if (options.json === true) {
          io.out(JSON.stringify(current ?? defaultAutoConfig(), null, JSON_INDENT));
        } else if (current === null) {
          io.out("Auto-swap is off (there is no auto.json). To turn it on: cca auto enable.");
        } else {
          io.out(describeConfig(current, env()));
        }
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not read auto.json");
        setExitCode(2);
      }
    });

  auto
    .command("simulate")
    .description(
      "Shows what auto-swap would do now, over the current state, and why. Read-only: it does not measure, swap or write anything.",
    )
    .addOption(
      new Option(
        "--scenario <name>",
        "run a synthetic scenario (fictional accounts, fast-moving usage) instead of the current state",
      ).choices(SCENARIO_NAMES),
    )
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean; scenario?: ScenarioName }) => {
      try {
        if (options.scenario !== undefined) {
          const timeZone = deps.timeZone ?? DEFAULT_TIME_ZONE;
          const scenario = await simulateScenario(
            { paths: resolvePaths(deps.env), clock, env: env() },
            options.scenario,
          );
          if (options.json === true) io.out(JSON.stringify(scenario, null, JSON_INDENT));
          else for (const line of formatScenario(scenario, timeZone)) io.out(line);
          return;
        }
        // No runtime.context(): it builds the swapper and the Keychain, and the simulation touches neither.
        const timeZone = deps.timeZone ?? DEFAULT_TIME_ZONE;
        const simulation = await simulateUnattended({
          paths: resolvePaths(deps.env),
          clock,
          commands,
          timeZone,
          env: env(),
          platform,
        });
        if (options.json === true) {
          io.out(JSON.stringify(simulationJson(simulation), null, JSON_INDENT));
        } else {
          for (const line of formatSimulation(simulation, timeZone)) io.out(line);
        }
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not simulate");
        setExitCode(2);
      }
    });

  function scheduleContext(): ScheduleContext {
    const { paths } = runtime.context();
    const scheduleEnv = env();
    const extraEnv: Record<string, string> = {};
    for (const key of [
      "CCA_HOME",
      "CCA_USER_HOME",
      "CCA_KEYCHAIN_BACKEND",
      "CCA_LAB_KEYCHAIN_DIR",
      BURN_EXPIRING_ENV,
    ] as const) {
      const value = scheduleEnv[key];
      if (value !== undefined) extraEnv[key] = value;
    }
    const uid = deps.uid ?? process.getuid?.();
    if (uid === undefined && platform === Platform.Macos) {
      throw new UserFacingError("could not determine your uid for launchctl");
    }
    return {
      commands,
      platform,
      unitDir: paths.systemdUserDir,
      plistFile: deps.launchAgentFile ?? paths.launchAgentFile,
      nodePath: deps.nodePath ?? stableNodePath(process.execPath),
      mainScript:
        deps.mainScript ??
        resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli", "main.js"),
      logFile: paths.autoLogFile,
      uid: uid ?? 0,
      extraEnv,
      resolveExecutable,
      fileExists: deps.fileExists ?? fileExistsAt,
    };
  }

  auto
    .command("install-schedule")
    .description(
      "Schedules auto-swap (a launchd agent on macOS, a systemd user timer on Linux and WSL2): a run every --every seconds; each one measures only when the adaptive check interval is due.",
    )
    .option(
      "--every <seconds>",
      "scheduler tick between runs; the shortest possible check interval",
      String(DEFAULT_INTERVAL_SECONDS),
    )
    .action(async (options: { every: string }) => {
      const seconds = Number(options.every);
      if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS) {
        io.err(`the interval must be a whole number of seconds, at least ${MIN_INTERVAL_SECONDS}`);
        setExitCode(2);
        return;
      }
      try {
        const config = await configStore().load();
        const result = await installSchedule(scheduleContext(), {
          intervalSeconds: seconds,
          notifyProgram: config?.notify?.command?.[0] ?? null,
          optionalPrograms: config?.notify?.command === undefined ? [WA_PROGRAM] : [],
          claudeProgram: deps.claudeCommand ?? "claude",
        });
        for (const message of result.messages) (result.ok ? io.out : io.err)(message);
        if (!isUnattendedAllowed(config)) {
          io.out(
            "Warning: auto-swap is not turned on yet; the schedule swaps nothing until you run: cca auto enable",
          );
        }
        setExitCode(result.ok ? 0 : 1);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not schedule");
        setExitCode(1);
      }
    });

  auto
    .command("uninstall-schedule")
    .description("Stops and removes the auto-swap schedule (launchd agent or systemd timer).")
    .action(async () => {
      try {
        const result = await uninstallSchedule(scheduleContext());
        for (const message of result.messages) io.out(message);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "could not unschedule");
        setExitCode(1);
      }
    });
}

/** The stable answer of `cca limit-hit --json` (version 1). No field carries a secret. */
export interface LimitHitAnswer {
  readonly version: 1;
  readonly action: "swap" | "keep" | "wait" | "error" | "disabled";
  readonly reason: string;
  readonly swapped: boolean;
  readonly from: string | null;
  readonly to: string | null;
  readonly activeAccountId: string | null;
  /** When the first limited account comes back (ISO), in `wait`; null otherwise or when unknown. */
  readonly firstReturnAt: string | null;
  readonly message: string;
}

/** Maps what the unattended run came to onto the answer and the exit code (0 decided, 1 swap failed, 2 not authorized). */
function limitHitAnswer(
  run: UnattendedRun,
  active: string | null,
): { readonly body: LimitHitAnswer; readonly exitCode: number } {
  const base = {
    version: 1,
    swapped: false,
    from: null,
    to: null,
    activeAccountId: active,
    firstReturnAt: null,
  } as const;
  if (run.kind === "unauthorized") {
    return {
      body: { ...base, action: "disabled", reason: "not-authorized", message: NOT_AUTHORIZED_MESSAGE },
      exitCode: 2,
    };
  }
  if (run.kind !== "done") {
    const message = run.kind === "config-error" ? run.message : "nothing to do";
    return { body: { ...base, action: "error", reason: "config-unreadable", message }, exitCode: 1 };
  }
  const { decision, outcome } = run.result;
  const common = { ...base, reason: decision.reason, from: decision.from, to: decision.to };
  if (decision.action === UnattendedAction.Swap && decision.to !== null) {
    if (outcome !== null && outcome !== SwapOutcome.Committed) {
      return {
        body: {
          ...common,
          action: "error",
          reason: outcome,
          message: `The swap from ${decision.from ?? "?"} to ${decision.to} did not complete (${outcome}); the slot was left as it was.`,
        },
        exitCode: 1,
      };
    }
    // `outcome` null: another run held the lock and delivered (or is delivering) it; the active account tells which.
    const swapped = outcome === SwapOutcome.Committed || active === decision.to;
    const message = swapped
      ? `Swapped the active account from ${decision.from ?? "?"} to ${decision.to}. Launch the process again.`
      : `A swap to ${decision.to} is being delivered by another run. Try again shortly.`;
    return { body: { ...common, action: "swap", swapped, message }, exitCode: 0 };
  }
  if (decision.action === UnattendedAction.Wait) {
    return {
      body: {
        ...common,
        action: "wait",
        firstReturnAt: decision.comebackAt?.toISOString() ?? null,
        message: decision.message,
      },
      exitCode: 0,
    };
  }
  return { body: { ...common, action: "keep", message: decision.message }, exitCode: 0 };
}

function describeConfig(config: AutoConfig, env: Readonly<Record<string, string | undefined>> = {}): string {
  const forced = burnExpiringFromEnv(env);
  const lines = [
    `On: ${config.enabled && config.unattended ? "yes" : "no"} (enabled=${config.enabled}, unattended=${config.unattended})`,
    `Authorized by: ${config.authorizedBy ?? "-"}${config.authorizedAt === null ? "" : ` at ${config.authorizedAt}`}`,
    `Worst-window threshold (5 h or week): ${config.thresholdPercent}% (default ${DEFAULT_THRESHOLD_PERCENT}%)`,
    `Minimum interval between swaps: ${config.minMinutesBetweenSwaps} min (no effect when the active account is blocked)`,
    `Preferred class: ${config.preferClass}; goes back to it with ${config.returnMarginPercent}% headroom below the threshold`,
    ...describeNotifyConfig(config.notify).map((line, index) =>
      index === 0 ? `Notification: ${line}` : line,
    ),
    `Near reset: 5 h window within ${config.nearResetFiveHourMinutes} min (default ${DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES}) or week within ${config.nearResetWeekHours} h (default ${DEFAULT_NEAR_RESET_WEEK_HOURS}); the active account stays until ${config.nearResetCeilingPercent}% (default ${DEFAULT_NEAR_RESET_CEILING_PERCENT}%)`,
    `Minimum headroom of a destination account: ${config.minCandidateSlackPercent}% (default ${DEFAULT_MIN_CANDIDATE_SLACK_PERCENT}%); with the active account blocked, at 99% or about to overflow: ${config.emergencySlackPercent}% (default ${DEFAULT_EMERGENCY_SLACK_PERCENT}%)`,
    `Minimum gain of a destination above the threshold: ${config.minDestinationGainPercent} points lighter than the active account (default ${DEFAULT_MIN_DESTINATION_GAIN_PERCENT}; an emergency takes any lighter one)`,
    `Usage projection: horizon of ${config.projectionHorizonMinutes} min (default ${DEFAULT_PROJECTION_HORIZON_MINUTES}), history of ${config.projectionLookbackMinutes} min (default ${DEFAULT_PROJECTION_LOOKBACK_MINUTES}), short window of ${config.projectionShortMinutes} min (default ${DEFAULT_PROJECTION_SHORT_MINUTES}), minimum span of ${config.projectionMinSpanMinutes} min (default ${DEFAULT_PROJECTION_MIN_SPAN_MINUTES}), safety factor ${config.projectionSafetyFactor} (default ${DEFAULT_PROJECTION_SAFETY_FACTOR})`,
    `Preventive exit: leaves when the projection reaches ${100 - config.safetyMarginPercent}% (safety margin ${config.safetyMarginPercent}%, default ${DEFAULT_SAFETY_MARGIN_PERCENT}%) inside the horizon`,
    `Absolute ceiling: any window at or above ${config.ceilingPercent}% (default ${DEFAULT_CEILING_PERCENT}%) leaves at once, skipping the minimum interval between swaps`,
    `Check interval: ${config.checkMinSeconds}-${config.checkMaxSeconds} s (default ${DEFAULT_CHECK_MIN_SECONDS}-${DEFAULT_CHECK_MAX_SECONDS}), at least ${config.minMeasureSeconds} s between real measurements (default ${DEFAULT_MIN_MEASURE_SECONDS}); a measurement is assumed to take up to ${config.measureLatencySeconds} s (default ${DEFAULT_MEASURE_LATENCY_SECONDS}), which is also the floor of the interval; the other accounts are measured for real every ${config.inactiveMeasureSeconds} s at most (default ${DEFAULT_INACTIVE_MEASURE_SECONDS})`,
    `Swap delivery: an urgent swap retries for up to ${config.swapPersistMinutes} min (default ${DEFAULT_SWAP_PERSIST_MINUTES}; 0 = few attempts only), waiting ${config.swapRetryInitialMs}-${config.swapRetryMaxMs} ms between attempts, with a ${config.urgentRecentWriteMs} ms recent-write window (default ${DEFAULT_URGENT_RECENT_WRITE_MS}); a run that loses the single-flight lock waits up to ${config.runLockWaitSeconds} s; the notification mentions a swap that needed ${config.swapSlowNotifySeconds} s or more`,
    `Unknown load: when the active account shows no load and sessions are open, a destination is judged at its own recent burn, then the active account's, then a floor of ${config.unknownLoadPercentPerMinute} points per minute (default ${DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE}; 0 = no floor)`,
    `Waking stopped sessions: mode ${config.wake.mode} (default ${DEFAULT_WAKE_MODE}; off, notify or resume), prompt "${config.wake.prompt}" for resumed sessions, up to ${config.wake.maxSessions} sessions per run (default ${DEFAULT_WAKE_MAX_SESSIONS}); see cca wake list`,
    burnLine(config, forced),
    `Harvest: another account's week resetting within ${config.harvestWeekHours} h (default ${DEFAULT_HARVEST_WEEK_HOURS}) with at least ${config.harvestMinSlackPercent}% leftover (default ${DEFAULT_HARVEST_MIN_SLACK_PERCENT}%)`,
  ];
  return lines.join("\n");
}

function eventOf(
  at: Date,
  type: CcaEvent["type"],
  decision: AutoDecision,
  folder: string,
  action: string,
  applied: boolean,
): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type,
    action,
    reason: decision.reason,
    from: decision.from,
    to: decision.to,
    folder,
    thresholdPercent: decision.thresholdPercent,
    fiveHourPercent: decision.fiveHourPercent,
    blocked: decision.blocked,
    applied,
    message: decision.message,
    origin: Origin.ManualAuto,
  };
}

/**
 * Homebrew's `process.execPath` points to the version folder (Cellar/node/<version>), which disappears on the next
 * update. If Homebrew's stable shortcut leads to the same binary, the shortcut is written into the schedule.
 */
export function stableNodePath(execPath: string): string {
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (realpathSync(candidate) === realpathSync(execPath)) {
        return candidate;
      }
    } catch {
      // shortcut does not exist: try the next one
    }
  }
  return execPath;
}

const BURN_EXPIRING_HELP =
  "burn an account whose week is about to reset down to the last token (ignores the threshold and the minimum interval for it; on by default)";

function burnLine(config: AutoConfig, forced: boolean | null): string {
  const base = `Burn expiring: ${config.burnExpiring ? "on" : "off"} (default ${DEFAULT_BURN_EXPIRING ? "on" : "off"}; ${config.burnExpiring ? "an account whose week resets" : "it would be used when an account's week resets"} within ${config.harvestWeekHours} h is used up to its limit, then another account takes over and it comes back when its 5 h window reopens; turn it off with --no-burn-expiring)`;
  if (forced === null || forced === config.burnExpiring) return base;
  return `Burn expiring: ${forced ? "on" : "off"} (${BURN_EXPIRING_ENV}=${forced ? "1" : "0"} overrides the file, which says ${config.burnExpiring ? "on" : "off"})`;
}
