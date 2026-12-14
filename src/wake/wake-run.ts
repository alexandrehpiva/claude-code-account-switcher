import { basename, join } from "node:path";
import type { WakeConfig } from "../auto/auto-config.js";
import { RunLock } from "../auto/run-lock.js";
import type { OriginName } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { appendWakeEvent } from "../integration/events.js";
import type { Notifier } from "../notify/notifier.js";
import { NotifyKind } from "../notify/settings.js";
import type { ProcessAliveCheck } from "../swap/lock.js";
import type { WakeLauncher } from "./detached-launcher.js";
import { type StalledSession, StalledSessionStore } from "./stalled-sessions.js";

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
/** The wake lock of a holder that died is taken over after this long. */
const WAKE_LOCK_STALE_MS = 10 * MS_PER_MINUTE;

/** What started a wake run. */
export const WakeTrigger = {
  /** `cca wake run`. */
  Manual: "manual",
  /** A swap was just committed by an auto run. */
  Swap: "swap",
  /** An auto run saw the active account with headroom and sessions from an earlier account still waiting. */
  Recovered: "recovered",
} as const;
export type WakeTrigger = (typeof WakeTrigger)[keyof typeof WakeTrigger];

export const WakeAction = {
  Done: "done",
  None: "none",
  Off: "off",
  Busy: "busy",
  Failed: "failed",
} as const;
export type WakeAction = (typeof WakeAction)[keyof typeof WakeAction];

export interface WakeContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly config: WakeConfig;
  readonly notifier: Notifier;
  readonly launcher: WakeLauncher;
  readonly isProcessAlive: ProcessAliveCheck;
  /** Account active in the slot right now; null = unknown (then only `force` makes a session eligible). */
  readonly activeAccountId: string | null;
  /** Treat every waiting session as eligible, whatever account it stopped on. */
  readonly force?: boolean;
  /** Decide and report only: nothing is sent, started or marked. */
  readonly dryRun?: boolean;
  readonly trigger: WakeTrigger;
  readonly origin?: OriginName;
  readonly log: (line: string) => void;
}

export interface WakeResult {
  readonly action: WakeAction;
  readonly mode: string;
  readonly dryRun: boolean;
  readonly considered: number;
  readonly eligible: number;
  readonly notified: number;
  readonly resumed: number;
  readonly stillOpen: number;
  readonly deferred: number;
  readonly failed: number;
  readonly message: string;
}

/**
 * Sessions to wake: not woken yet, and stopped on an account other than the active one (so a swap happened since they
 * stopped) or `force`. A session whose account is unknown never qualifies without `force`.
 */
export function eligibleSessions(
  sessions: readonly StalledSession[],
  activeAccountId: string | null,
  force: boolean,
): StalledSession[] {
  return sessions.filter(
    (session) =>
      session.wokenAt === null &&
      (force ||
        (activeAccountId !== null && session.accountId !== null && session.accountId !== activeAccountId)),
  );
}

/** Is there anything for `runWake` to do? A cheap read, used by the auto run before it bothers to wake. */
export async function hasSessionsToWake(
  context: Pick<WakeContext, "paths" | "clock" | "activeAccountId">,
): Promise<boolean> {
  const store = new StalledSessionStore(context.paths.stalledSessionsFile, context.clock);
  return eligibleSessions(await store.list(), context.activeAccountId, false).length > 0;
}

export function folderNameOf(session: StalledSession): string {
  return session.cwd === null ? "(unknown folder)" : basename(session.cwd) || session.cwd;
}

export function ageText(at: string, now: Date): string {
  const minutes = Math.max(0, Math.round((now.getTime() - Date.parse(at)) / MS_PER_MINUTE));
  if (minutes < 1) return "under 1 min";
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min`;
  const rest = minutes % MINUTES_PER_HOUR;
  return `${Math.floor(minutes / MINUTES_PER_HOUR)} h${rest === 0 ? "" : ` ${rest} min`}`;
}

function notificationText(
  waiting: readonly StalledSession[],
  resumed: readonly StalledSession[],
  now: Date,
): string {
  const lines: string[] = [];
  if (waiting.length > 0) {
    lines.push(
      `${waiting.length} Claude Code session${waiting.length === 1 ? "" : "s"} stopped on a usage limit:`,
      ...waiting.map((session) => `- ${folderNameOf(session)} (stopped ${ageText(session.at, now)} ago)`),
      'Send "continue" in each one to resume it.',
    );
  }
  if (resumed.length > 0) {
    lines.push(
      `Resumed on their own (the session was closed): ${resumed.map((session) => folderNameOf(session)).join(", ")}.`,
    );
  }
  return lines.join("\n");
}

/**
 * Wakes the sessions that a usage limit stopped. One run at a time (a lock), and a session is woken once: it is marked
 * as soon as it was notified or resumed. A failure never throws and never touches a swap: it becomes the result and the
 * `wake.run` event.
 */
export async function runWake(context: WakeContext): Promise<WakeResult> {
  const dryRun = context.dryRun === true;
  const lock = new RunLock({
    file: join(context.paths.home, "wake-run.lock"),
    clock: context.clock,
    staleMs: WAKE_LOCK_STALE_MS,
    isAlive: context.isProcessAlive,
  });
  const handle = dryRun ? null : await lock.tryAcquire(`wake-${context.trigger}`);
  if (!dryRun && handle === null) {
    return finish(context, emptyResult(context, WakeAction.Busy, "another wake run is in progress"));
  }
  try {
    return await work(context);
  } catch {
    // Fixed text: an error message may carry a path or an argument.
    return finish(
      context,
      emptyResult(context, WakeAction.Failed, "the wake run failed; nothing was undone"),
    );
  } finally {
    await handle?.release();
  }
}

function emptyResult(context: WakeContext, action: WakeAction, message: string): WakeResult {
  return {
    action,
    mode: context.config.mode,
    dryRun: context.dryRun === true,
    considered: 0,
    eligible: 0,
    notified: 0,
    resumed: 0,
    stillOpen: 0,
    deferred: 0,
    failed: 0,
    message,
  };
}

async function work(context: WakeContext): Promise<WakeResult> {
  const { config, clock } = context;
  const dryRun = context.dryRun === true;
  const store = new StalledSessionStore(context.paths.stalledSessionsFile, clock);
  const waiting = (await store.list()).filter((session) => session.wokenAt === null);
  if (config.mode === "off") {
    return finish(context, {
      ...emptyResult(context, WakeAction.Off, "waking sessions is off (auto.json, wake.mode)"),
      considered: waiting.length,
    });
  }
  const eligible = eligibleSessions(waiting, context.activeAccountId, context.force === true);
  const chosen = eligible.slice(0, config.maxSessions);
  const base = {
    considered: waiting.length,
    eligible: eligible.length,
    deferred: eligible.length - chosen.length,
  };
  if (chosen.length === 0) {
    return finish(context, {
      ...emptyResult(context, WakeAction.None, "no stopped session is waiting for a wake"),
      ...base,
    });
  }

  // A session may be resumed only when its process is certainly gone: a second process on the same session would
  // corrupt the conversation. An unknown pid counts as open.
  const closed = (session: StalledSession): boolean =>
    config.mode === "resume" &&
    session.cwd !== null &&
    session.pid !== null &&
    !context.isProcessAlive(session.pid);
  const toResume = chosen.filter(closed);
  const resumed: StalledSession[] = [];
  const toNotify: StalledSession[] = chosen.filter((session) => !toResume.includes(session));
  let failed = 0;
  if (!dryRun) {
    for (const session of toResume) {
      try {
        await context.launcher.resume({
          sessionId: session.sessionId,
          cwd: session.cwd ?? "",
          prompt: config.prompt,
        });
        resumed.push(session);
      } catch {
        // Could not start it: the owner is told instead, so the session is not forgotten.
        toNotify.push(session);
        failed += 1;
      }
    }
  } else {
    resumed.push(...toResume);
  }

  let notified = 0;
  if (toNotify.length > 0 || resumed.length > 0) {
    const text = notificationText(toNotify, resumed, clock.now());
    if (dryRun) {
      notified = toNotify.length;
      context.log(`wake (dry run) would send:\n${text}`);
    } else {
      try {
        await context.notifier.send(text, NotifyKind.Swap);
        notified = toNotify.length;
      } catch {
        failed += toNotify.length;
        context.log("Failed to send the wake notification.");
      }
    }
  }
  if (!dryRun) {
    const woken = [...resumed, ...(notified > 0 ? toNotify : [])].map((session) => session.sessionId);
    await store.markWoken(woken);
  }
  const stillOpen = chosen.filter(
    (session) => session.pid !== null && context.isProcessAlive(session.pid),
  ).length;
  const verb = dryRun ? "would be" : "were";
  return finish(context, {
    action: failed > 0 && resumed.length + notified === 0 ? WakeAction.Failed : WakeAction.Done,
    mode: config.mode,
    dryRun,
    ...base,
    notified,
    resumed: resumed.length,
    stillOpen,
    failed,
    message: `${notified} ${verb} notified, ${resumed.length} ${verb} resumed, ${stillOpen} still open, ${base.deferred} left for the next run, ${failed} failed`,
  });
}

async function finish(context: WakeContext, result: WakeResult): Promise<WakeResult> {
  context.log(`wake ${result.action}: ${result.message}`);
  if (result.dryRun) return result;
  try {
    await appendWakeEvent(context.paths.eventsFile, {
      version: 1,
      at: context.clock.now().toISOString(),
      type: "wake.run",
      action: result.action,
      trigger: context.trigger,
      ...(context.origin === undefined ? {} : { origin: context.origin }),
      mode: result.mode,
      considered: result.considered,
      eligible: result.eligible,
      notified: result.notified,
      resumed: result.resumed,
      stillOpen: result.stillOpen,
      deferred: result.deferred,
      failed: result.failed,
      message: result.message,
    });
  } catch {
    context.log("Could not write the wake event.");
  }
  return result;
}
