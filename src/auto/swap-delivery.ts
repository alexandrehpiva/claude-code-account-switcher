import type { OriginName } from "../core/origin.js";
import type { ClockPort } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { SwapOutcome } from "../swap/constants.js";
import { SwapRefusalCode } from "../swap/errors.js";
import type { SwapReport } from "../swap/swapper.js";
import type { AutoConfig } from "./auto-config.js";
import { labelOf } from "./messages.js";
import { type RunLock, WaitResult } from "./run-lock.js";
import { type UnattendedDecision, UnattendedReason } from "./unattended-decision.js";

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;

/** Attempts at the same non-urgent swap in the same run (the first one included). */
export const SWAP_MAX_ATTEMPTS = 4;
/** Wait between attempts of a non-urgent swap: longer than the strict recent-write window (10 s). */
export const SWAP_RETRY_DELAY_MS = 15_000;
/** How long one attempt queues for the swap lock held by another swap (manual, or an attempt of another process). */
export const SWAP_LOCK_WAIT_MS = 3000;
/** Poll interval while waiting for the run lock or the swap lock. */
export const RUN_LOCK_POLL_MS = 250;
/** Rolled-back swaps whose verification found the slot overwritten are retried at most this many times per run. */
export const MAX_OVERWRITE_RETRIES = 3;
/** The run lock of a stuck holder expires this long after the persistence deadline. */
export const RUN_LOCK_STALE_MARGIN_MS = 2 * MS_PER_MINUTE;
/** Event and log lines for attempts: the first few, then every tenth, then the last one. */
const RECORD_FIRST_ATTEMPTS = 3;
const RECORD_EVERY = 10;

/** Machine-readable reasons of the swap-delivery events (`reason` of the `auto.swap` events). */
export const DeliveryCode = {
  Committed: "swap-committed",
  Noop: "swap-noop",
  RefusedRecentWrite: "swap-refused-recent-write",
  RefusedLockBusy: "swap-refused-lock-busy",
  RefusedOther: "swap-refused",
  RolledBackOverwritten: "swap-rolled-back-overwritten",
  RolledBack: "swap-rolled-back",
  RestoreFailed: "swap-restore-failed",
  Deadline: "swap-deadline",
  RunLockWait: "run-lock-wait",
  RunLockBusy: "run-lock-busy",
  RunLockSuperseded: "run-lock-superseded",
} as const;
export type DeliveryCode = (typeof DeliveryCode)[keyof typeof DeliveryCode];

const URGENT_REASONS: readonly UnattendedReason[] = [
  UnattendedReason.ExitBlocked,
  UnattendedReason.ExitCeiling,
  UnattendedReason.ExitProjected,
  UnattendedReason.ExitThreshold,
  UnattendedReason.ExitUnmeasured,
  UnattendedReason.ExitAllSpent,
];

/**
 * An urgent exit: the active account is blocked, at or above the ceiling, projected to run out, or at or above the
 * threshold. Being stranded on it costs more than any wait, so its swap is delivered persistently.
 */
export function isUrgentDecision(decision: Pick<UnattendedDecision, "reason">): boolean {
  return URGENT_REASONS.includes(decision.reason);
}

/** Wait before attempt `attempt + 1`: `initialMs`, growing by half each time, up to `maxMs`. Deterministic (no jitter). */
export function retryDelayMs(attempt: number, initialMs: number, maxMs: number): number {
  return Math.min(maxMs, Math.round(initialMs * 1.5 ** (attempt - 1)));
}

/** Stable reason code of a swap report. */
export function deliveryCodeOf(report: SwapReport): DeliveryCode {
  switch (report.outcome) {
    case SwapOutcome.Committed:
      return DeliveryCode.Committed;
    case SwapOutcome.Noop:
      return DeliveryCode.Noop;
    case SwapOutcome.Refused:
      if (report.refusalCode === SwapRefusalCode.RecentSlotWrite) return DeliveryCode.RefusedRecentWrite;
      if (report.refusalCode === SwapRefusalCode.LockBusy) return DeliveryCode.RefusedLockBusy;
      return DeliveryCode.RefusedOther;
    case SwapOutcome.RolledBack:
      return report.slotOverwritten === true ? DeliveryCode.RolledBackOverwritten : DeliveryCode.RolledBack;
    case SwapOutcome.RestoreFailed:
      return DeliveryCode.RestoreFailed;
    default:
      return DeliveryCode.RefusedOther;
  }
}

/** Does this result clear by itself soon? Only these are retried; everything else needs a decision or a person. */
function retryable(code: DeliveryCode, persistent: boolean): boolean {
  if (code === DeliveryCode.RefusedRecentWrite) return true;
  return persistent && (code === DeliveryCode.RefusedLockBusy || code === DeliveryCode.RolledBackOverwritten);
}

export interface AttemptRecord {
  readonly attempt: number;
  readonly code: DeliveryCode;
  readonly report: SwapReport;
  readonly elapsedMs: number;
  /** Wait before the next attempt; null = no more attempts. */
  readonly nextDelayMs: number | null;
  readonly persistent: boolean;
  /** Attempts the run allows (non-persistent mode only); null = bounded by the deadline instead. */
  readonly maxAttempts: number | null;
}

export interface WaitRecord {
  readonly code: DeliveryCode;
  readonly message: string;
  readonly waitedMs: number;
}

export interface DeliveryParams {
  readonly swapper: {
    swap(
      to: string,
      options: {
        urgent: boolean;
        waitMs: number;
        pollMs: number;
        sleep: (ms: number) => Promise<void>;
        origin: OriginName;
        reasonCode: string;
      },
    ): Promise<SwapReport>;
    loadState(): Promise<{ activeAccountId: string | null }>;
  };
  readonly decision: Pick<UnattendedDecision, "from" | "to" | "reason">;
  readonly config: AutoConfig;
  readonly clock: ClockPort;
  readonly sleep: (ms: number) => Promise<void>;
  readonly lock: RunLock;
  /** Label written into the run lock (`scheduled`, `limit-hit`, ...). */
  readonly holder: string;
  /** Who triggered this run; recorded in the swap journal. */
  readonly origin: OriginName;
  readonly pollMs?: number;
  /** Called for each attempt that is worth a line (the first few, every tenth, and the last). */
  readonly onAttempt: (record: AttemptRecord) => Promise<void>;
  /** Called once when the run lock is lost and the process starts to wait, and once when it gives up or finds the work done. */
  readonly onWait: (record: WaitRecord) => Promise<void>;
}

export type DeliveryResult =
  | {
      readonly kind: "swapped";
      readonly report: SwapReport;
      readonly attempts: number;
      readonly elapsedMs: number;
      readonly persistent: boolean;
      /** Persistent mode ran out of time with the swap still pending. */
      readonly deadlineHit: boolean;
    }
  /** Another process delivered the swap (or changed the active account) while this one waited: nothing to do. */
  | { readonly kind: "superseded"; readonly waitedMs: number }
  /** The holder was still working when the wait ran out: it keeps trying, this process does not stack. */
  | { readonly kind: "busy"; readonly waitedMs: number };

const MAX_LOCK_ROUNDS = 100;

/**
 * Delivers one swap with single-flight across processes and, for an urgent exit, persistence.
 *
 * Single-flight: the process that wins the run lock tries; the others do NOT try, they wait (bounded by
 * `runLockWaitSeconds`) for the holder to finish and read the state again: when the active account is no longer the one
 * the decision left, the work is done (`superseded`); otherwise they take over. Persistence: an urgent swap
 * (`isUrgentDecision`, `swapPersistMinutes` > 0) retries with a short growing backoff until it commits or the deadline
 * passes, with the short recent-write window; a non-urgent one keeps the few-attempts behaviour.
 */
export async function deliverSwap(params: DeliveryParams): Promise<DeliveryResult> {
  const { config, sleep, lock, decision } = params;
  const to = decision.to;
  if (to === null) throw new Error("deliverSwap needs a destination");
  const pollMs = params.pollMs ?? RUN_LOCK_POLL_MS;
  const budgetMs = config.runLockWaitSeconds * MS_PER_SECOND;
  let waitedMs = 0;
  let announced = false;
  for (let round = 0; round < MAX_LOCK_ROUNDS; round += 1) {
    const handle = await lock.tryAcquire(params.holder);
    if (handle !== null) {
      try {
        if (await moved(params)) {
          await params.onWait({
            code: DeliveryCode.RunLockSuperseded,
            message: "the active account already changed; nothing left to do",
            waitedMs,
          });
          return { kind: "superseded", waitedMs };
        }
        return await persist(params, to);
      } finally {
        await handle.release();
      }
    }
    const remaining = budgetMs - waitedMs;
    if (!announced) {
      announced = true;
      const holder = await lock.holder();
      await params.onWait({
        code: DeliveryCode.RunLockWait,
        message: `another run (${holder?.holder ?? "unknown"}, pid ${holder?.pid ?? "?"}) is delivering a swap; waiting up to ${Math.round(remaining / MS_PER_SECOND)} s for it`,
        waitedMs,
      });
    }
    if (remaining <= 0) break;
    const waited = await lock.waitForRelease(remaining, pollMs, sleep);
    waitedMs = Math.min(budgetMs, waitedMs + waited.waitedMs);
    if (waited.result === WaitResult.TimedOut) break;
    if (await moved(params)) {
      await params.onWait({
        code: DeliveryCode.RunLockSuperseded,
        message:
          "the run that held the swap finished and the active account already changed; nothing left to do",
        waitedMs,
      });
      return { kind: "superseded", waitedMs };
    }
  }
  await params.onWait({
    code: DeliveryCode.RunLockBusy,
    message: `the run delivering the swap was still working after ${Math.round(waitedMs / MS_PER_SECOND)} s; leaving it to that run`,
    waitedMs,
  });
  return { kind: "busy", waitedMs };
}

/** Is the active account no longer the one the decision leaves? (another process swapped, or an outside switch). */
async function moved(params: DeliveryParams): Promise<boolean> {
  const state = await params.swapper.loadState();
  return state.activeAccountId !== params.decision.from;
}

async function persist(params: DeliveryParams, to: string): Promise<DeliveryResult> {
  const { config, clock, sleep, swapper } = params;
  const urgent = isUrgentDecision(params.decision);
  const persistent = urgent && config.swapPersistMinutes > 0;
  const startedAt = clock.now().getTime();
  const deadline = startedAt + config.swapPersistMinutes * MS_PER_MINUTE;
  let overwrites = 0;
  let deadlineHit = false;
  for (let attempt = 1; ; attempt += 1) {
    const report = await swapper.swap(to, {
      urgent: persistent,
      waitMs: persistent ? SWAP_LOCK_WAIT_MS : 0,
      pollMs: RUN_LOCK_POLL_MS,
      sleep,
      origin: params.origin,
      reasonCode: params.decision.reason,
    });
    const code = deliveryCodeOf(report);
    if (code === DeliveryCode.RolledBackOverwritten) overwrites += 1;
    const wantsRetry = retryable(code, persistent) && overwrites <= MAX_OVERWRITE_RETRIES;
    const now = clock.now().getTime();
    let delay: number | null = null;
    if (wantsRetry) {
      if (persistent) {
        const remaining = deadline - now;
        if (remaining <= 0) deadlineHit = true;
        else
          delay = Math.min(
            retryDelayMs(attempt, config.swapRetryInitialMs, config.swapRetryMaxMs),
            remaining,
          );
      } else if (attempt < SWAP_MAX_ATTEMPTS) {
        delay = SWAP_RETRY_DELAY_MS;
      }
    }
    const record: AttemptRecord = {
      attempt,
      code,
      report,
      elapsedMs: now - startedAt,
      nextDelayMs: delay,
      persistent,
      maxAttempts: persistent ? null : SWAP_MAX_ATTEMPTS,
    };
    const worthALine = attempt <= RECORD_FIRST_ATTEMPTS || attempt % RECORD_EVERY === 0 || delay === null;
    if (worthALine) {
      await params.onAttempt(record);
    }
    if (delay === null) {
      return {
        kind: "swapped",
        report,
        attempts: attempt,
        elapsedMs: now - startedAt,
        persistent,
        deadlineHit,
      };
    }
    await sleep(delay);
    if (await moved(params)) {
      // Someone else (a manual swap, an outside switch) changed the active account while this waited: stop pushing.
      const waitedMs = clock.now().getTime() - startedAt;
      await params.onWait({
        code: DeliveryCode.RunLockSuperseded,
        message: "the active account changed while the swap was being retried; not swapping again",
        waitedMs,
      });
      return { kind: "superseded", waitedMs };
    }
  }
}

/** Notification text for an urgent swap that took long: appended to the normal "swapped" message. */
export function slowSwapSuffix(elapsedMs: number, attempts: number): string {
  return ` It took ${Math.round(elapsedMs / MS_PER_SECOND)} s and ${attempts} attempts because other Claude Code sessions kept writing to the login.`;
}

/** Notification text when an urgent swap could not be delivered before the deadline. */
export function swapDeadlineText(
  views: readonly AccountView[],
  decision: Pick<UnattendedDecision, "from" | "to">,
  minutes: number,
  attempts: number,
): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return `ATTENTION: could not swap the Claude Code account from ${from} to ${to} in ${minutes} min (${attempts} attempts): other sessions kept writing to the login or another swap was running. ${from} is still active and may be at its limit. I keep trying on every run. Details: cca swap-log. To do it now while you are present: cca swap ${decision.to ?? "<account>"} --live.`;
}
