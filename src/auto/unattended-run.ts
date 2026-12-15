import { join } from "node:path";
import { Origin, type OriginName, originOfRun } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { PlatformName } from "../core/platform.js";
import type { ClockPort, UsageSample } from "../core/types.js";
import { GuardService } from "../guard/guard-service.js";
import { pausedBySentinelText } from "../guard/messages.js";
import { AccountSource } from "../integration/account-source.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { type AccountView, isAnthropicMeasurable } from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { bothWindowsMeasured, headroomPercent } from "../meter/usage-math.js";
import { MeterOrigin } from "../meter/usage-meter.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { raiseAlarm } from "../notify/alarm.js";
import { alarmRouteOf } from "../notify/alarm-route.js";
import { createNotifier } from "../notify/create-notifier.js";
import { type ExecutableResolver, type Notifier, NotifyChannel } from "../notify/notifier.js";
import type { OsChannelDeps } from "../notify/os-channel.js";
import { NotifyKind, resolveNotifySettings } from "../notify/settings.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationStore } from "../registry/reservations.js";
import { SwapOutcome } from "../swap/constants.js";
import { SwapRefusalCode } from "../swap/errors.js";
import { type ProcessAliveCheck, systemProcessAlive } from "../swap/lock.js";
import type { HotSwapper } from "../swap/swapper.js";
import { DetachedClaudeLauncher, type WakeLauncher } from "../wake/detached-launcher.js";
import { type LimitSignal, scanTranscriptsForLimit } from "../wake/limit-scan.js";
import { describeStalledSessions } from "../wake/session-brief.js";
import { StalledSessionStore } from "../wake/stalled-sessions.js";
import { hasSessionsToWake, runWake, WakeTrigger } from "../wake/wake-run.js";
import type { AutoConfig } from "./auto-config.js";
import { type AutoState, AutoStateStore, nextHarvestState } from "./auto-state.js";
import { type CheckInterval, CheckReason, checkIntervalAfter } from "./check-interval.js";
import { MEASURE_GAP_SECONDS } from "./check-pace.js";
import type { CommandRunner } from "./command-runner.js";
import { readDecisions } from "./decisions-reader.js";
import { announceIdentityIssues } from "./identity-alert.js";
import { manualSwapRespect } from "./manual-swap.js";
import {
  labelOf,
  measurementRecoveredText,
  noCandidateText,
  noGainText,
  overThresholdAlarmText,
  recoveredAlarmText,
  swapDoneText,
  swapFailedText,
  swapRefusedText,
  unmeasuredAlarmText,
} from "./messages.js";
import { announceDefaultOn, migrateWeekWindows } from "./migrations.js";
import { chooseDecider } from "./mode-decider.js";
import { readAutoModes } from "./modes-store.js";
import { applyObservedRejections, nextObservedRejections, observedWindowOf } from "./observed-rejection.js";
import { discoverOpenFolders } from "./open-folders.js";
import {
  evaluatePriority,
  isGuardPaused,
  markPriorityEntered,
  type PriorityRunDeps,
  priorityStoreOf,
} from "./priority-run.js";
import { RunLock } from "./run-lock.js";
import {
  type AttemptRecord,
  DeliveryCode,
  deliverSwap,
  RUN_LOCK_STALE_MARGIN_MS,
  slowSwapSuffix,
  swapDeadlineText,
  type WaitRecord,
} from "./swap-delivery.js";
import {
  isDeliberateKeep,
  RejectionCode,
  rejectionPhrase,
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
  UnattendedReason,
  WorstWindow,
  worstUsage,
} from "./unattended-decision.js";
import { UsageHistoryStore } from "./usage-history.js";
import { folderSource, type HealCandidate, healCandidates, healIsNeeded } from "./vault-heal.js";

/** While every account is spent, the others are measured at least this often (s). */
const EXHAUSTED_MEASURE_SECONDS = 60;
/** Sessions that stopped up to this long before the monitor noticed the exhaustion still count as stopped by it. */
const RECOVERY_LOOKBACK_MS = 60 * 60_000;
const UNMEASURED_KEY_PREFIX = "unmeasured:";
const NOTIFY_SENT = "sent";
const NOTIFY_FAILED = "failed";
const NOTIFY_FALLBACK = "fallback";

export { SWAP_MAX_ATTEMPTS, SWAP_RETRY_DELAY_MS } from "./swap-delivery.js";
/** Consecutive runs fully refused because of a recent write before notifying you (once). */
export const REFUSAL_NOTIFY_ROUNDS = 2;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;

export type Sleep = (ms: number) => Promise<void>;

/** Real wait (`setTimeout`); tests inject a `sleep` that only advances the clock. */
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface UnattendedContext {
  /** true = measure again ignoring the cache (triggered by the Claude Code limit hook). */
  readonly fresh?: boolean;
  /** Claude Code just reported a limit (the limit hook): measures fresh and any exit skips the minimum interval between swaps. */
  readonly limitHit?: boolean;
  /** Account that was active when the transcript limit was seen. Absent = the active account of this run. */
  readonly limitAccountId?: string | null;
  /** `resetsAt` from that transcript record, when it names one. */
  readonly limitResetsAt?: string | null;
  /** Window named by that record, already mapped (`five-hour` / `week`). */
  readonly limitWindow?: "five-hour" | "week" | null;
  /** The run was asked for by an external client (`cca limit-hit`): only changes the origin written to events, journals and the log. */
  readonly client?: boolean;
  /** A run of the schedule: it measures again (ignoring the cache) when the last real measurement is older than `minMeasureSeconds`. */
  readonly scheduled?: boolean;
  readonly paths: CcaPaths;
  readonly config: AutoConfig;
  /** Environment that picks the decision (`CCA_AUTO_MODE`). Default: the process environment. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly swapper: HotSwapper;
  readonly clock: ClockPort;
  /** Default: macOS. Picks how open sessions are found and how the alarm tells the user to restart the jobs. */
  readonly platform?: PlatformName;
  readonly meterRunner: ProcessRunner;
  readonly claudeCommand: string;
  readonly timeZone: string;
  readonly commands: CommandRunner;
  /** Tests only: replaces the notification sending. Default: `notify.command` from auto.json, else WhatsApp with fallback. */
  readonly notifier?: Notifier;
  /** The desktop notification channel of this machine; absent = none (tests). */
  readonly os?: OsChannelDeps;
  /** Finds `wa` (and any program) on the PATH. Absent = `wa` counts as not installed. */
  readonly resolveExecutable?: ExecutableResolver;
  /** Terminal for the fallback notification; null/absent = no terminal. */
  readonly writeTerminal?: ((text: string) => void) | null;
  /** Tests only: replaces the wait between attempts of a swap and the wait for the run lock. Default: `setTimeout`. */
  readonly sleep?: Sleep;
  /** Tests only: replaces the liveness check of the run-lock holder (default: `process.kill(pid, 0)`). */
  readonly isProcessAlive?: ProcessAliveCheck;
  /** Tests only: replaces the detached `claude --resume` of the wake step. */
  readonly wakeLauncher?: WakeLauncher;
  /** Tests only: poll interval (ms) while waiting for the run lock. */
  readonly runLockPollMs?: number;
  /** false = only decides and records the decision (no swap, no notification). */
  readonly apply: boolean;
  readonly log: (line: string) => void;
}

export interface UnattendedResult {
  readonly decision: UnattendedDecision;
  /** Swap outcome (`committed`, `refused`...) or null if there was no attempt. */
  readonly outcome: string | null;
  readonly journalId: string | null;
  /** Was the notification handled (sent or shown by the fallback)? null = there was nothing to notify. */
  readonly notified: boolean | null;
  /** true = the swap was decided but not made because notify-only is on (so `outcome` null is not "another run"). */
  readonly notifyOnly?: true;
  /** When the next scheduled run should measure, and why; null = not recorded (a run without `apply`). */
  readonly nextCheck: { readonly at: string; readonly seconds: number; readonly reason: string } | null;
}

/** A scheduled run may start this much (ms) before `nextCheckAt`: launchd ticks do not land on the exact second. */
export const CHECK_SLACK_MS = 10_000;

export interface DueContext {
  readonly paths: CcaPaths;
  readonly config: AutoConfig;
  readonly clock: ClockPort;
  readonly meterRunner: ProcessRunner;
  readonly claudeCommand: string;
  readonly timeZone: string;
}

/**
 * Concrete limit signal: a session transcript (`~/.claude/projects`) got a limit record (`rate_limit_event` rejected,
 * or an API error 429 / `rate_limit_error`) since the last look. It does not wait for the next check: the run that
 * follows measures fresh and treats the active account as having hit a limit (`limitHit`), and the sessions that
 * stopped are recorded for the alarm. The rejection also sticks (`observedRejections`) until that window resets,
 * so a later `/usage` that still shows headroom cannot swap the slot back onto it. Only the default slot's
 * sessions are covered (accounts with their own folder keep their transcripts elsewhere). Reads only the end of
 * the few transcripts changed in the last minutes.
 */
export interface LimitDetection {
  readonly hit: boolean;
  readonly accountId: string | null;
  readonly resetsAt: string | null;
  readonly window: "five-hour" | "week" | null;
}

const NO_LIMIT: LimitDetection = { hit: false, accountId: null, resetsAt: null, window: null };

export async function detectLimitSignal(
  context: Pick<DueContext, "paths" | "clock">,
  apply: boolean,
): Promise<LimitDetection> {
  const { paths, clock } = context;
  const store = new AutoStateStore(paths.autoStateFile);
  const state = await store.load();
  const now = clock.now();
  const since = state.lastLimitScanAt === null ? now : new Date(state.lastLimitScanAt);
  let signals: LimitSignal[];
  try {
    signals = await scanTranscriptsForLimit(join(paths.userHome, ".claude", "projects"), now, since);
  } catch {
    return NO_LIMIT;
  }
  if (apply) await store.update({ lastLimitScanAt: now.toISOString() });
  if (signals.length === 0) return NO_LIMIT;
  const active = (await new AccountSource(paths).load()).state.activeAccountId;
  if (apply) {
    const stalled = new StalledSessionStore(paths.stalledSessionsFile, clock);
    for (const signal of signals) {
      await stalled.record({
        sessionId: signal.sessionId,
        cwd: signal.cwd,
        transcriptPath: signal.transcriptPath,
        pid: null,
        accountId: active,
        at: signal.at,
        errorType: "rate_limit",
      });
    }
  }
  const newest = signals.reduce((best, signal) =>
    Date.parse(signal.at) >= Date.parse(best.at) ? signal : best,
  );
  return {
    hit: true,
    accountId: active,
    resetsAt: newest.resetsAt,
    window: observedWindowOf(newest.window),
  };
}

/**
 * Is a scheduled run due? The run measures from `nextCheckAt` on (see `checkIntervalAfter`); the ticks before it
 * exit at once without measuring, deciding or logging. No recorded time = due. Even before `nextCheckAt` the run
 * becomes due when the files that Claude Code itself keeps current (statusline, rate-limit headers; no process is
 * started) already show the active account blocked or at the ceiling: a limit that appears between two checks does
 * not wait for the next one.
 */
export async function isCheckDue(context: DueContext): Promise<boolean> {
  const { paths, clock, config } = context;
  const { nextCheckAt } = await new AutoStateStore(paths.autoStateFile).load();
  if (nextCheckAt === null || clock.now().getTime() >= Date.parse(nextCheckAt) - CHECK_SLACK_MS) return true;
  const snapshot = await new AccountSource(paths).load();
  const active = snapshot.views.find((view) => view.account.id === snapshot.state.activeAccountId);
  if (active === undefined || !isAnthropicMeasurable(active)) return false;
  const meter = createDefaultMeter({
    paths,
    clock,
    runner: context.meterRunner,
    claudeCommand: context.claudeCommand,
    timeZone: context.timeZone,
  });
  const [reading] = await meter.measure([active.account], {
    live: false,
    fresh: true,
    identity: snapshot.liveHashes,
  });
  if (reading === undefined || !reading.measured) return false;
  const worst = worstUsage(reading.sample, clock.now());
  return worst !== null && (worst.window === WorstWindow.Blocked || worst.percent >= config.ceilingPercent);
}

/**
 * One auto-swap cycle: syncs with the slot, measures, decides and (with `apply`) swaps and notifies.
 * A notification failure never undoes the swap; it becomes an event. With `apply` it also records the new
 * measurements in the short history (`usage-history.json`) and the harvest in progress (`auto-state.json`);
 * without `apply` it writes nothing besides the decision event. A swap refused because of a recent slot write
 * is repeated in the same run (up to `SWAP_MAX_ATTEMPTS`, with `SWAP_RETRY_DELAY_MS` between them); without
 * success, `lastSwapAt` is not written and the next run repeats the decision. Two consecutive runs fully
 * refused (`auto-state.json`, `refusal` field) notify you once; a completed swap or a non-swap decision
 * clears the record.
 */
export async function runUnattendedCycle(context: UnattendedContext): Promise<UnattendedResult> {
  const startedAt = context.clock.now();
  const result = await runCycle(context);
  if (!context.apply) return { ...result, nextCheck: null };
  return { ...result, nextCheck: await recordNextCheck(context, result, startedAt) };
}

type CycleResult = Omit<UnattendedResult, "nextCheck">;

/**
 * Decides when the next scheduled run should measure and writes it to `auto-state.json`. The interval counts from
 * the start of this cycle, so a short interval is the spacing between measurements and not measurement plus wait;
 * a measurement that took longer than the interval pushes the next one to just after this one ended.
 */
async function recordNextCheck(
  context: UnattendedContext,
  result: CycleResult,
  startedAt: Date,
): Promise<CheckInterval & { at: string }> {
  const { paths, config, clock } = context;
  const swapAttempted = result.outcome !== null;
  const interval: CheckInterval = swapAttempted
    ? // After a swap, or a refused or failed attempt: confirm the new situation soon.
      { seconds: config.checkMinSeconds, reason: "urgent" }
    : checkIntervalAfter(
        result.decision,
        config,
        clock.now(),
        await holdExitPercentOf(paths, result.decision),
      );
  const finished = clock.now().getTime();
  // After a swap, or when waiting for a reset, the interval counts from now: it is a wait, not a cadence.
  const cadence = swapAttempted || interval.reason === CheckReason.Waiting;
  const target = (cadence ? finished : startedAt.getTime()) + interval.seconds * MS_PER_SECOND;
  const at = new Date(Math.max(target, finished + MEASURE_GAP_SECONDS * MS_PER_SECOND)).toISOString();
  const store = new AutoStateStore(paths.autoStateFile);
  await store.update({ nextCheckAt: at });
  return { ...interval, at };
}

/** While a priority holds its account the check pace counts down to the priority's stop percent, not to the rule's exit. */
async function holdExitPercentOf(paths: CcaPaths, decision: UnattendedDecision): Promise<number | undefined> {
  if (decision.reason !== UnattendedReason.PriorityHold) return undefined;
  return (await priorityStoreOf(paths).load()).priority?.stopAtPercent;
}

async function runCycle(context: UnattendedContext): Promise<CycleResult> {
  const { paths, config, clock, log } = context;
  const origin = originOfRun(context);
  const events = new EventLog(paths.eventsFile);
  const stateStore = new AutoStateStore(paths.autoStateFile);

  const external = await context.swapper.syncWithSlot();
  if (external !== null) {
    log(`Notice: ${external}.`);
    // Not a swap cca did: the slot changed under it (a /login, the VS Code extension). Recorded so the history
    // can tell it apart from the swaps that cca delivered.
    await events.append(externalSwitchEvent(config, clock.now(), external));
  }

  let snapshot = await new AccountSource(paths).load();
  const activeId = snapshot.state.activeAccountId;
  const blocked = new Set(snapshot.views.filter((view) => !view.runnableNow).map((view) => view.account.id));
  const meter = createDefaultMeter({
    paths,
    clock,
    runner: context.meterRunner,
    claudeCommand: context.claudeCommand,
    timeZone: context.timeZone,
    commandApplies: (account) => !blocked.has(account.id),
  });
  const measurable = snapshot.views.filter(isAnthropicMeasurable).map((view) => view.account);
  let state = await stateStore.load();
  const before = clock.now();
  // A scheduled run measures for real (the 5 min cache would make a short interval pointless), but never twice
  // within `minMeasureSeconds`; a limit report or `--fresh` always measures.
  const staleEnough =
    state.lastMeasuredAt === null ||
    before.getTime() - Date.parse(state.lastMeasuredAt) >= config.minMeasureSeconds * MS_PER_SECOND;
  const forced = context.fresh === true || context.limitHit === true;
  const identity = snapshot.liveHashes;
  let readings: Awaited<ReturnType<typeof meter.measure>>;
  if (context.scheduled === true) {
    // The active account is measured every run, as often as its pace asks; the others only when their numbers
    // are `inactiveMeasureSeconds` old (they idle, so their numbers move slowly), and the rest of the time they
    // come from the cache. One account is measured at a time, not all of them every few seconds.
    const activeHash = measurable.find((account) => account.id === activeId)?.accountHash ?? null;
    const isActiveReal = (account: (typeof measurable)[number]): boolean =>
      account.id === activeId || (activeHash !== null && account.accountHash === activeHash);
    const activeGroup = measurable.filter(isActiveReal);
    const others = measurable.filter((account) => !isActiveReal(account));
    const othersDue =
      forced ||
      state.othersMeasuredAt === null ||
      before.getTime() - Date.parse(state.othersMeasuredAt) >=
        // With every account spent the one that returns is an inactive account: its number must not be minutes old.
        (state.exhaustedSince === null
          ? config.inactiveMeasureSeconds
          : Math.min(config.inactiveMeasureSeconds, EXHAUSTED_MEASURE_SECONDS)) *
          MS_PER_SECOND;
    const [activeReadings, otherReadings] = await Promise.all([
      meter.measure(activeGroup, { live: true, fresh: forced || staleEnough, identity }),
      meter.measure(others, { live: othersDue, fresh: othersDue, identity }),
    ]);
    readings = [...activeReadings, ...otherReadings];
    if (context.apply && othersDue && others.length > 0) {
      state = await stateStore.update({ othersMeasuredAt: clock.now().toISOString() });
    }
  } else {
    readings = await meter.measure(measurable, { live: true, fresh: forced, identity });
  }
  const open = await discoverOpenFolders(context.commands, context.platform);
  const { policy } = await new PolicyStore(paths.policyFile).load();
  // Applies the patch to the latest file (another run may have written it since this one started) and follows
  // what is on disk, so the notify-once checks below see the current memory.
  const save = async (patch: Partial<AutoState>): Promise<void> => {
    state = await stateStore.update(patch);
  };
  const history = new UsageHistoryStore(paths.usageHistoryFile);
  const now = clock.now();
  if (context.apply && readings.some((reading) => reading.origin === MeterOrigin.Source)) {
    await save({ lastMeasuredAt: now.toISOString() });
  }

  // A rejection already seen (this run, or an earlier one whose window has not reset) blocks the account even
  // when the raw reading still shows headroom. The history keeps the raw sample; the decision and the heal see
  // the hold. Otherwise a stale 9% sends the slot back onto the account Claude Code just refused.
  const measuredSamples = readings.filter((reading) => reading.measured).map((reading) => reading.sample);
  const rejection = nextObservedRejections({
    previous: state.observedRejections,
    now,
    limitAccountId: context.limitHit === true ? (context.limitAccountId ?? activeId) : null,
    limitResetsAt: context.limitResetsAt ?? null,
    limitWindow: context.limitWindow ?? null,
    thresholdPercent: config.thresholdPercent,
    samples: measuredSamples,
  });
  if (context.apply) await save({ observedRejections: [...rejection.holds] });
  for (const entry of rejection.added) {
    log(
      `Remembering the usage limit of ${entry.accountId} (${entry.window}) until ${entry.until}: a later reading that still shows headroom will not put this account back in the slot.`,
    );
  }
  const decisionUsage = applyObservedRejections(
    new Map(measuredSamples.map((sample) => [sample.accountId, sample])),
    rejection.holds,
    now,
  );

  // A stale vault copy of an account whose own folder is logged in and measured with headroom is refreshed from the
  // folder before deciding, but only when the active account is close to its exit (or cannot be measured): then the
  // account is a real destination and the swap would otherwise drop it. A held rejection is already blocked above,
  // so it is not healed back into a destination.
  let healFailures: readonly HealFailure[] = [];
  if (context.apply) {
    const usageNow = decisionUsage;
    const activeSample = activeId === null ? undefined : usageNow.get(activeId);
    const activeWorstNow =
      activeSample === undefined ||
      readings.find((reading) => reading.accountId === activeId)?.measured !== true
        ? null
        : (worstUsage(activeSample, now)?.percent ?? null);
    const candidates = healIsNeeded(activeWorstNow, config)
      ? healCandidates(snapshot.views, usageNow, snapshot.liveHashes, config, now)
      : [];
    if (candidates.length > 0) {
      const outcome = await healCopies(context, candidates, events, now);
      healFailures = outcome.failed;
      if (outcome.healed.length > 0) snapshot = await new AccountSource(paths).load();
    }
  }

  // The active account counts as unmeasured when this run got no reading for it; the counter is what lets a
  // measurement that keeps failing stop freezing the swap (see `unmeasuredExit`).
  const activeReading = readings.find((reading) => reading.accountId === activeId);
  const activeUnmeasured = activeId !== null && activeReading?.measured !== true;
  const unmeasuredRounds = activeUnmeasured ? state.unmeasuredRounds + 1 : 0;
  const modes = (await readAutoModes(paths)).modes;
  const { decide } = chooseDecider(modes, context.env ?? process.env);
  const decideInput: UnattendedInput = {
    // The switch "use the week that is about to expire" lives in auto-modes.json; an unusable file reads as on.
    config: { ...config, weekExpiryEnabled: modes.weekExpiryEnabled },
    views: snapshot.views,
    activeAccountId: snapshot.state.activeAccountId,
    usage: decisionUsage,
    policy,
    reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
    now,
    userHome: paths.userHome,
    folders: open.folders,
    foldersUnknown: open.unknown,
    lastSwapAt: lastSwapOf(state.lastSwapAt, snapshot.state.lastSwap?.finishedAt ?? null),
    timeZone: context.timeZone,
    history: await history.load(),
    burnProfiles: await history.loadProfiles(),
    harvest: state.harvest,
    limitHit: context.limitHit === true,
    unmeasuredRounds,
    manualSwap: await manualSwapRespect(paths, clock, modes.respectManualMinutes),
    excludedAccounts: modes.excludedAccounts,
  };
  // A priority in force (cca priority start) sits over the rule: it holds its account, relays when its 5 h window
  // is full and comes back. The rule's own decision is computed first and stays the one used when it does not act.
  const priorityDeps: PriorityRunDeps = { paths, clock, events, apply: context.apply, origin, log };
  const priorityRun = await evaluatePriority(priorityDeps, decideInput, decide(decideInput));
  const decision = priorityRun.decision;
  if (context.apply && unmeasuredRounds !== state.unmeasuredRounds) await save({ unmeasuredRounds });
  if (context.apply) {
    try {
      await history.record(
        readings.filter((reading) => reading.measured).map((reading) => reading.sample),
        now,
      );
    } catch {
      // The history only feeds the projection; failing to write it must not block the swap.
      log("Notice: could not write the measurement history.");
    }
  }
  const swapping = decision.action === UnattendedAction.Swap && decision.to !== null;
  // `notifyOnly`: the decision stands, but it is told instead of delivered. The guard pause keeps its own behaviour.
  const notifyOnly =
    context.apply && swapping && modes.notifyOnly && !(await isGuardPaused(paths)) ? decision : null;
  const repeatedNotice = notifyOnly !== null && (await isRepeatedNotifyOnly(paths.eventsFile, notifyOnly));
  // A `keep` with the same reason as the last decision event, a few minutes ago, is not written again: the log line
  // below still shows it, but `events.jsonl` does not grow on every measured run.
  if (!isRepeatedKeep(state, decision, now, context.apply) && !repeatedNotice) {
    await events.append({
      ...eventOf(
        config,
        now,
        EventType.AutoDecision,
        decision,
        decision.action,
        swapping && context.apply && notifyOnly === null,
        origin,
      ),
      ...(decision.rejected.length === 0 ? {} : { rejected: decision.rejected }),
    });
    if (context.apply) {
      await save({
        lastDecisionEvent: { action: decision.action, reason: decision.reason, at: now.toISOString() },
      });
    }
  }
  log(`${decision.action}: ${decision.message}`);
  if (context.apply)
    await alarmIfStuck(
      context,
      snapshot.views,
      decision,
      unmeasuredRounds,
      activeReading?.failures ?? [],
      state,
      save,
      freeButDropped(snapshot.views, decision, readings, config, now, healFailures),
    );

  const notifier =
    context.notifier ??
    createNotifier({
      runner: context.commands,
      settings: resolveNotifySettings(config.notify),
      ...(context.os === undefined ? {} : { os: context.os }),
      writeTerminal: context.writeTerminal ?? null,
      log,
      ...(context.resolveExecutable === undefined ? {} : { resolveExecutable: context.resolveExecutable }),
    });
  /** Sends the notification. `true` = handled (delivered or shown by the fallback): the situation is not retried. */
  const notify = async (text: string, kind: NotifyKind = NotifyKind.Refusal): Promise<boolean> => {
    try {
      const channel = await notifier.send(text, kind);
      const action = channel === NotifyChannel.Fallback ? NOTIFY_FALLBACK : NOTIFY_SENT;
      await events.append(notifyEvent(config, clock.now(), decision, action, text, origin, channel));
      return true;
    } catch {
      // Fixed text: the error message may carry the command's arguments.
      await events.append(
        notifyEvent(
          config,
          clock.now(),
          decision,
          NOTIFY_FAILED,
          "failed to send the notification; the swap was kept",
          origin,
        ),
      );
      log("Failed to send the notification; the swap was kept.");
      return false;
    }
  };
  // The priority ended by itself in this run (term, week, login, account): the owner is told once.
  for (const notice of priorityRun.notices) await notify(notice.text, notice.kind);

  /**
   * Wakes the sessions that a limit stopped (see `cca wake`). A failure here is only a log line and an event: it never
   * undoes a swap and never throws. `onlyIfAny` skips the step (no event) when no session qualifies, so the cheap check
   * can run on every measured run.
   */
  const wakeSessions = async (
    trigger: WakeTrigger,
    activeAccountId: string,
    onlyIfAny: boolean,
  ): Promise<void> => {
    if (!context.apply) return;
    try {
      const claude = (await context.resolveExecutable?.("claude")) ?? context.claudeCommand;
      const wakeContext = {
        paths,
        clock,
        config: config.wake,
        notifier,
        launcher: context.wakeLauncher ?? new DetachedClaudeLauncher({ claudeCommand: claude }),
        isProcessAlive: context.isProcessAlive ?? systemProcessAlive,
        activeAccountId,
        trigger,
        origin,
        log,
      };
      if (onlyIfAny && (config.wake.mode === "off" || !(await hasSessionsToWake(wakeContext)))) return;
      await runWake(wakeContext);
    } catch {
      log("Notice: waking the stopped sessions failed; the swap was kept.");
    }
  };

  if (context.apply) await migrateWeekWindows({ paths, clock, notify });
  if (context.apply) await announceDefaultOn({ paths, clock, notify });
  if (context.apply) await announceIdentityIssues({ views: snapshot.views, state, send: notify, save });

  /**
   * Every account was spent and one has headroom again: ONE alarm (the assistant's session, else a report to the owner)
   * with the sessions that stopped on the limit, their last action and the command to resume each. Nothing is woken
   * here: that is the assistant's decision. Remembered (`exhaustedSince` cleared) only once it went out.
   */
  const announceRecovery = async (swappedTo: string | null): Promise<void> => {
    if (!context.apply || state.exhaustedSince === null || activeId === null) return;
    const since = Date.parse(state.exhaustedSince) - RECOVERY_LOOKBACK_MS;
    const stalled = (await new StalledSessionStore(paths.stalledSessionsFile, clock).list()).filter(
      (session) => session.wokenAt === null && Date.parse(session.at) >= since,
    );
    const channel = await raiseAlarm({
      runner: context.commands,
      ...(context.resolveExecutable === undefined ? {} : { resolveExecutable: context.resolveExecutable }),
      sessionId: config.alarmSessionId,
      route: alarmRouteOf(config.notify, context.os),
      text: recoveredAlarmText(
        snapshot.views,
        activeId,
        swappedTo,
        await describeStalledSessions(stalled, clock.now()),
        config.wake.mode === "resume",
      ),
    });
    log(
      channel === null
        ? "Recovery alarm: could not be delivered; trying again."
        : `Recovery alarm sent (${channel}).`,
    );
    if (channel === null) return;
    // The alarm already told about these sessions: the generic wake must not tell about them a second time.
    if (config.wake.mode !== "resume")
      await new StalledSessionStore(paths.stalledSessionsFile, clock).markWoken(
        stalled.map((session) => session.sessionId),
      );
    await save({ exhaustedSince: null });
  };

  if (decision.action === UnattendedAction.Wait) {
    if (context.apply && state.exhaustedSince === null)
      await save({ exhaustedSince: clock.now().toISOString() });
    if (!context.apply) return { decision, outcome: null, journalId: null, notified: null };
    await save({ harvest: nextHarvestState(state.harvest, decision, null, activeId), refusal: null });
    if (state.noCandidateKey === decision.situationKey) {
      return { decision, outcome: null, journalId: null, notified: null };
    }
    const notified = await notify(
      noCandidateText(snapshot.views, decision, config.thresholdPercent, context.timeZone),
    );
    // Remembered only after the message went out (or the fallback showed it): a failed send is retried next run.
    if (notified) await save({ noCandidateKey: decision.situationKey });
    return { decision, outcome: null, journalId: null, notified };
  }

  if (!swapping || decision.to === null || !context.apply) {
    if (context.apply && !swapping) {
      await save({ harvest: nextHarvestState(state.harvest, decision, null, activeId), refusal: null });
      const noGain =
        decision.action === UnattendedAction.Keep &&
        decision.reason === UnattendedReason.NoLighterAccount &&
        decision.situationKey !== null;
      if (noGain && state.noGainKey !== decision.situationKey) {
        const notified = await notify(noGainText(snapshot.views, decision, config.minDestinationGainPercent));
        if (notified) await save({ noGainKey: decision.situationKey });
      } else if (!noGain && state.noGainKey !== null) {
        await save({ noGainKey: null });
      }
      if (
        decision.action === UnattendedAction.Keep &&
        (decision.reason === UnattendedReason.ActiveWithinLimit ||
          decision.reason === UnattendedReason.NoLighterAccount)
      ) {
        // The situation has passed: a new squeeze in the future will be notified again.
        await save({ noCandidateKey: null, failureKey: null });
      }
      // The active account has headroom: sessions that stopped on an earlier account can go on.
      if (
        decision.action === UnattendedAction.Keep &&
        decision.reason === UnattendedReason.ActiveWithinLimit
      ) {
        await announceRecovery(null);
        if (activeId !== null) await wakeSessions(WakeTrigger.Recovered, activeId, true);
      }
    }
    return { decision, outcome: null, journalId: null, notified: null };
  }

  if (notifyOnly !== null) {
    // The same decision as the one just told is not told again; a different one is.
    const notified = repeatedNotice
      ? null
      : await notify(notifyOnlyText(snapshot.views, notifyOnly), NotifyKind.Refusal);
    return { decision, outcome: null, journalId: null, notified, notifyOnly: true };
  }

  // Guard: with swapping paused (a new Claude Code version that did not pass, or an incoherent slot) nothing is swapped.
  // The authorization in auto.json stays intact; only the guard turns it back on (cca guard resume).
  const guard = new GuardService({ paths, clock, notifier, log });
  const pause = await guard.currentPause();
  if (pause !== null) {
    const text = pausedBySentinelText(pause.version, pause.reason);
    await events.append({
      ...eventOf(config, now, EventType.AutoDecision, decision, "paused", false, origin),
      reason: "guard-paused",
      message: text,
    });
    log(text);
    return { decision, outcome: null, journalId: null, notified: null };
  }

  const failureKey = `${decision.from ?? "?"}->${decision.to}`;
  const sleep = context.sleep ?? realSleep;
  // Some Claude Code sessions refresh the credential every ~25 s, so the slot is often "recently written" and other
  // processes may be firing the same swap. One process at a time delivers it (the run lock); an urgent swap is
  // retried with a short backoff until it commits or `swapPersistMinutes` pass. Each attempt line is an event.
  const attemptEvent = async (record: AttemptRecord): Promise<void> => {
    await events.append({
      ...eventOf(config, clock.now(), EventType.AutoSwap, decision, record.report.outcome, true, origin),
      reason: record.code,
      journalId: record.report.journalId,
      message: attemptMessage(record),
    });
    const of = record.maxAttempts === null ? "" : ` of ${record.maxAttempts}`;
    const label =
      record.attempt === 1 && record.nextDelayMs === null ? "swap" : `swap (attempt ${record.attempt}${of})`;
    log(`${label}: ${record.report.outcome} [${record.code}]. ${record.report.messages.join(" ")}`);
    if (record.nextDelayMs !== null) {
      log(`Trying again in ${Math.round(record.nextDelayMs / MS_PER_SECOND)} s.`);
    }
  };
  const waitEvent = async (record: WaitRecord): Promise<void> => {
    await events.append({
      ...eventOf(config, clock.now(), EventType.AutoSwap, decision, "deferred", true, origin),
      reason: record.code,
      message: record.message,
    });
    log(`${record.message} [${record.code}]`);
  };
  const delivery = await deliverSwap({
    swapper: context.swapper,
    decision,
    config,
    clock,
    sleep,
    lock: new RunLock({
      file: join(paths.home, "auto-run.lock"),
      clock,
      staleMs: config.swapPersistMinutes * MS_PER_MINUTE + RUN_LOCK_STALE_MARGIN_MS,
      ...(context.isProcessAlive === undefined ? {} : { isAlive: context.isProcessAlive }),
    }),
    holder: context.limitHit === true ? "limit-hit" : context.scheduled === true ? "scheduled" : "manual",
    origin,
    ...(context.runLockPollMs === undefined ? {} : { pollMs: context.runLockPollMs }),
    onAttempt: attemptEvent,
    onWait: waitEvent,
  });
  if (delivery.kind !== "swapped") {
    // Another run is delivering (or already delivered) this swap: nothing is written, nothing is notified from here.
    return {
      decision,
      outcome: delivery.kind === "busy" ? DeliveryCode.RunLockBusy : DeliveryCode.RunLockSuperseded,
      journalId: null,
      notified: null,
    };
  }
  const { report } = delivery;

  if (report.outcome === SwapOutcome.Committed) {
    const allSpent = decision.reason === UnattendedReason.ExitAllSpent;
    await markPriorityEntered(priorityDeps, decideInput, priorityRun.identity, decision);
    await save({
      lastSwapAt: clock.now().toISOString(),
      // Moving to the account that returns first is the same "all spent" situation: it is not announced a second time.
      noCandidateKey: allSpent
        ? `${[...decision.waitingAccountIds].sort().join(",")}|${decision.comebackAt?.toISOString() ?? "?"}`
        : null,
      ...(allSpent && state.exhaustedSince === null ? { exhaustedSince: clock.now().toISOString() } : {}),
      failureKey: null,
      harvest: nextHarvestState(state.harvest, decision, report.outcome, decision.to),
      refusal: null,
    });
    const slow =
      delivery.persistent &&
      delivery.elapsedMs >= config.swapSlowNotifySeconds * MS_PER_SECOND &&
      delivery.attempts > 1;
    const notified = await notify(
      swapDoneText(snapshot.views, decision, context.timeZone) +
        (slow ? slowSwapSuffix(delivery.elapsedMs, delivery.attempts) : ""),
      NotifyKind.Swap,
    );
    if (!allSpent) await announceRecovery(decision.to);
    await wakeSessions(WakeTrigger.Swap, decision.to, false);
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  await save({ harvest: nextHarvestState(state.harvest, decision, report.outcome, activeId) });
  if (delivery.deadlineHit) {
    // An urgent swap that persisted to its deadline and still did not commit: say so at once, but only once per swap.
    const previous = state.refusal;
    const sameSwap = previous !== null && previous.key === failureKey;
    const alreadyNotified = sameSwap && previous.notified;
    const rounds = sameSwap ? previous.rounds + 1 : 1;
    await save({ refusal: { key: failureKey, rounds, notified: alreadyNotified } });
    await events.append({
      ...eventOf(config, clock.now(), EventType.AutoSwap, decision, "deadline", true, origin),
      reason: DeliveryCode.Deadline,
      message: `the swap did not commit within ${config.swapPersistMinutes} min (${delivery.attempts} attempts)`,
    });
    if (alreadyNotified)
      return { decision, outcome: report.outcome, journalId: report.journalId, notified: null };
    const notified = await notify(
      swapDeadlineText(snapshot.views, decision, config.swapPersistMinutes, delivery.attempts),
    );
    if (notified) await save({ refusal: { key: failureKey, rounds, notified: true } });
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  if (report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.RecentSlotWrite) {
    // All attempts of the run refused: count the run; on the second in a row notify you, only once.
    const previous = state.refusal;
    const sameSwap = previous !== null && previous.key === failureKey;
    const rounds = sameSwap ? previous.rounds + 1 : 1;
    const due = rounds >= REFUSAL_NOTIFY_ROUNDS && !(sameSwap && previous.notified);
    const alreadyNotified = sameSwap && previous.notified;
    await save({ refusal: { key: failureKey, rounds, notified: alreadyNotified } });
    if (!due) return { decision, outcome: report.outcome, journalId: report.journalId, notified: null };
    const notified = await notify(swapRefusedText(snapshot.views, decision, rounds));
    if (notified) await save({ refusal: { key: failureKey, rounds, notified: true } });
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  const failed: readonly string[] = [SwapOutcome.RolledBack, SwapOutcome.RestoreFailed];
  if (failed.includes(report.outcome) && state.failureKey !== failureKey) {
    const notified = await notify(
      swapFailedText(snapshot.views, decision, report.outcome !== SwapOutcome.RestoreFailed),
    );
    if (notified) await save({ failureKey });
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  if (report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.IncoherentSlot) {
    // Incoherent slot state: what Claude Code writes does not match what is expected. The guard pauses and notifies once.
    const notified = await guard.pauseForIncoherentSlot(report.messages.join(" "));
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  // Refused (e.g. a recent write to the slot) or already notified: tries again on the next run, with no notification.
  return { decision, outcome: report.outcome, journalId: report.journalId, notified: null };
}

/** How long a repeated, unchanged `keep` decision stays out of `events.jsonl` (a heartbeat event is written after it). */
export const KEEP_EVENT_COLLAPSE_MS = 30 * MS_PER_MINUTE;

/** A `keep` with the same reason as the last decision event written less than `KEEP_EVENT_COLLAPSE_MS` ago. */
function isRepeatedKeep(state: AutoState, decision: UnattendedDecision, now: Date, apply: boolean): boolean {
  const last = state.lastDecisionEvent;
  return (
    apply &&
    decision.action === UnattendedAction.Keep &&
    last !== null &&
    last.action === decision.action &&
    last.reason === decision.reason &&
    now.getTime() - Date.parse(last.at) < KEEP_EVENT_COLLAPSE_MS
  );
}

/**
 * `notifyOnly`: is this swap the one the newest decision event already holds back (same accounts, same reason)? Then
 * its notice was sent in an earlier run and neither the event nor the notice is repeated. Any other decision in
 * between (a keep, another destination) makes it a new one.
 */
async function isRepeatedNotifyOnly(eventsFile: string, decision: UnattendedDecision): Promise<boolean> {
  const [newest] = await readDecisions(eventsFile, 1);
  return (
    newest !== undefined &&
    newest.action === UnattendedAction.Swap &&
    !newest.applied &&
    newest.from === decision.from &&
    newest.to === decision.to &&
    newest.reason === decision.reason
  );
}

/** The notice of a swap that `notifyOnly` did not make: where it would go and why. */
function notifyOnlyText(views: Parameters<typeof labelOf>[0], decision: UnattendedDecision): string {
  return `Would swap to ${labelOf(views, decision.to ?? "?")}, but notify-only is on, so nothing was swapped. ${decision.message}`;
}

/** Last swap, automatic (`auto-state.json`) or not (`swap-state.json`): the more recent of the two. */
export function lastSwapOf(autoLastSwapAt: string | null, vaultLastSwapAt: string | null): Date | null {
  const times = [autoLastSwapAt, vaultLastSwapAt].flatMap((value) =>
    value === null ? [] : [Date.parse(value)],
  );
  return times.length === 0 ? null : new Date(Math.max(...times));
}

function attemptMessage(record: AttemptRecord): string {
  const seconds = Math.round(record.elapsedMs / MS_PER_SECOND);
  const next =
    record.nextDelayMs === null
      ? "no further attempt"
      : `next in ${Math.round(record.nextDelayMs / MS_PER_SECOND)} s`;
  return `attempt ${record.attempt}, ${seconds} s since the first; ${next}. ${record.report.messages.join(" ")}`;
}

function eventOf(
  config: AutoConfig,
  at: Date,
  type: CcaEvent["type"],
  decision: UnattendedDecision,
  action: string,
  applied: boolean,
  origin: OriginName,
): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type,
    action,
    reason: decision.reason,
    from: decision.from,
    to: decision.to,
    folder: "",
    thresholdPercent: config.thresholdPercent,
    fiveHourPercent: null,
    blocked: decision.fromWorst?.window === "blocked",
    applied,
    message: decision.message,
    worstPercent: decision.fromWorst?.percent ?? null,
    unattended: true,
    origin,
  };
}

/** The slot showed another account than cca's state: someone switched outside cca. */
function externalSwitchEvent(config: AutoConfig, at: Date, notice: string): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type: EventType.AutoSwap,
    action: "detected",
    reason: "external-switch",
    from: null,
    to: null,
    folder: "",
    thresholdPercent: config.thresholdPercent,
    fiveHourPercent: null,
    blocked: false,
    applied: false,
    message: notice,
    unattended: true,
    origin: Origin.External,
  };
}

function notifyEvent(
  config: AutoConfig,
  at: Date,
  decision: UnattendedDecision,
  action: string,
  message: string,
  origin: OriginName,
  channel?: NotifyChannel,
): CcaEvent {
  return {
    ...eventOf(config, at, EventType.AutoNotify, decision, action, true, origin),
    message,
    ...(channel === undefined ? {} : { channel }),
  };
}

/**
 * Wakes the owner (and an agent session, when `alarmSessionId` is set) when the automatic swap cannot protect the
 * active account: its measurement keeps failing, or it is past the threshold and no swap is happening. Sent once per
 * situation (`alarmKey`); a calm run clears the key so the next trouble alarms again.
 */
async function alarmIfStuck(
  context: UnattendedContext,
  views: Parameters<typeof unmeasuredAlarmText>[0]["views"],
  decision: UnattendedDecision,
  unmeasuredRounds: number,
  activeFailures: readonly string[],
  state: AutoState,
  save: (patch: Partial<AutoState>) => Promise<void>,
  dropped: readonly DroppedFree[] = [],
): Promise<void> {
  const { config } = context;
  const activeId = decision.from;
  const swapping = decision.action === UnattendedAction.Swap && decision.to !== null;
  let key: string | null = null;
  let text = "";
  if (activeId !== null && unmeasuredRounds >= config.unmeasuredSwapRounds) {
    // The same error is told once; a different one (another message, another account) is told again.
    key = `${UNMEASURED_KEY_PREFIX}${activeId}:${activeFailures.join("|")}`;
    text = unmeasuredAlarmText({
      views,
      activeId,
      rounds: unmeasuredRounds,
      failures: activeFailures,
      decision,
      timeZone: context.timeZone,
      ...(context.platform === undefined ? {} : { platform: context.platform }),
    });
  } else if (
    activeId !== null &&
    !swapping &&
    decision.action !== UnattendedAction.Wait &&
    !isDeliberateKeep(decision) &&
    decision.fromWorst !== null &&
    decision.fromWorst.percent >= config.thresholdPercent
  ) {
    // `wait` (no account has headroom) already has its own notification and nothing an agent could do about it; a
    // deliberate keep (near reset, reserved, minimum interval, minimum gain) is the rule working, not a failure.
    key = `over-threshold:${activeId}${dropped.length === 0 ? "" : `:dropped:${dropped.map((entry) => entry.accountId).join(",")}`}`;
    text =
      overThresholdAlarmText(views, activeId, decision.fromWorst.percent, config.thresholdPercent) +
      droppedFreeText(views, dropped);
  }
  if (key === null) {
    if (state.alarmKey !== null) {
      // It works again: say so once, so nobody keeps working against an alarm that is over.
      if (state.alarmKey.startsWith(UNMEASURED_KEY_PREFIX) && activeId !== null) {
        await raiseAlarm({
          runner: context.commands,
          ...(context.resolveExecutable === undefined
            ? {}
            : { resolveExecutable: context.resolveExecutable }),
          sessionId: null,
          route: alarmRouteOf(context.config.notify, context.os),
          text: measurementRecoveredText(views, activeId),
        });
      }
      await save({ alarmKey: null });
    }
    return;
  }
  if (state.alarmKey === key) return;
  const channel = await raiseAlarm({
    runner: context.commands,
    ...(context.resolveExecutable === undefined ? {} : { resolveExecutable: context.resolveExecutable }),
    sessionId: config.alarmSessionId,
    route: alarmRouteOf(context.config.notify, context.os),
    text,
  });
  context.log(
    channel === null
      ? "Alarm: could not be delivered; trying again on the next run."
      : `Alarm sent (${channel}).`,
  );
  // Remembered only after it went out: an alarm that failed is retried next run.
  if (channel !== null) await save({ alarmKey: key });
}

/** An account that is free (both windows measured, headroom) but was dropped for a reason that can be fixed. */
export interface DroppedFree {
  readonly accountId: string;
  readonly headroom: number;
  /** `heal-failed` = the automatic refresh of the vault copy was tried and failed; otherwise the stable rejection code. */
  readonly reason: string;
}

interface HealFailure {
  readonly accountId: string;
}

const RECOVERABLE: readonly string[] = [RejectionCode.VaultObsolete, RejectionCode.NotInVault];

/** Free accounts the decision dropped for a recoverable reason, so the alarm can say who and what to do. */
function freeButDropped(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  readings: readonly { accountId: string; sample: UsageSample; measured: boolean }[],
  config: AutoConfig,
  now: Date,
  failures: readonly HealFailure[],
): DroppedFree[] {
  const failed = new Set(failures.map((entry) => entry.accountId));
  return decision.rejected.flatMap((entry): DroppedFree[] => {
    if (!RECOVERABLE.includes(entry.reason)) return [];
    const reading = readings.find((candidate) => candidate.accountId === entry.accountId);
    if (reading === undefined || !reading.measured || !bothWindowsMeasured(reading.sample)) return [];
    const headroom = headroomPercent(reading.sample, now);
    if (
      headroom === null ||
      headroom < Math.min(config.minCandidateSlackPercent, config.emergencySlackPercent)
    )
      return [];
    if (!views.some((view) => view.account.id === entry.accountId)) return [];
    return [
      {
        accountId: entry.accountId,
        headroom,
        reason: failed.has(entry.accountId) ? "heal-failed" : entry.reason,
      },
    ];
  });
}

function droppedFreeText(views: readonly AccountView[], dropped: readonly DroppedFree[]): string {
  if (dropped.length === 0) return "";
  const lines = dropped.map((entry) => {
    const view = views.find((candidate) => candidate.account.id === entry.accountId);
    const folder = view?.account.configDir ?? null;
    const fix =
      folder === null
        ? `cca vault login ${entry.accountId} --replace (needs you)`
        : `cca vault import ${entry.accountId} --from ${folder} --allow-shared-owner --live, or cca vault login ${entry.accountId} --replace for an independent token (needs you)`;
    return `${labelOf(views, entry.accountId)} has ${Math.round(entry.headroom)}% real headroom measured but was left out (${entry.reason === "heal-failed" ? "the automatic refresh of its vault copy failed" : rejectionPhrase(entry.reason, "UTC")}); fix: ${fix}.`;
  });
  return ` A FREE account was not used: ${lines.join(" ")} Swap to it by hand with cca_swap once the copy is fresh.`;
}

/** Refreshes the stale vault copies from the account folders; a failure is remembered for the alarm, never thrown. */
async function healCopies(
  context: UnattendedContext,
  candidates: readonly HealCandidate[],
  events: EventLog,
  now: Date,
): Promise<{ readonly healed: readonly string[]; readonly failed: readonly HealFailure[] }> {
  const healed: string[] = [];
  const failed: HealFailure[] = [];
  for (const candidate of candidates) {
    try {
      await context.swapper.vault.import(
        candidate.accountId,
        folderSource(candidate.configDir),
        candidate.label,
        {
          allowSharedOwner: true,
        },
      );
      healed.push(candidate.accountId);
      context.log(
        `Healed the vault copy of ${candidate.accountId} from its own folder (${Math.round(candidate.headroom)}% headroom measured).`,
      );
      await events.append({
        version: 1,
        at: now.toISOString(),
        type: EventType.AutoDecision,
        action: "heal",
        reason: "vault-copy-healed",
        from: null,
        to: candidate.accountId,
        folder: "",
        thresholdPercent: context.config.thresholdPercent,
        fiveHourPercent: null,
        blocked: false,
        applied: true,
        message: `the stale vault copy of ${candidate.accountId} was refreshed from its own folder`,
        worstPercent: null,
        unattended: true,
        origin: originOfRun(context),
      });
    } catch {
      failed.push({ accountId: candidate.accountId });
      context.log(`Could not heal the vault copy of ${candidate.accountId} from its folder.`);
    }
  }
  return { healed, failed };
}
