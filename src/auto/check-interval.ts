// Pure adaptive check interval (see docs/SMART-SWAP.md): how long to wait before the next measurement,
// from how full the active account is, how fast it is filling and how close that is to an exit.
import type { AutoConfig } from "./auto-config.js";
import { type CheckPaceParams, CLOSE_BAND_SECONDS, floorSeconds, intervalByDistance } from "./check-pace.js";
import {
  UnattendedAction,
  type UnattendedDecision,
  UnattendedReason,
  WorstWindow,
} from "./unattended-decision.js";

const MS_PER_SECOND = 1000;
/** Margin (s) after the first account's return before measuring it: the reset must have passed by then. */
export const RETURN_SLACK_SECONDS = 5;

export const CheckReason = {
  /** The active account could not be evaluated: look again soon. */
  Unknown: "unknown",
  /** Nothing to watch: no account is usable, or it waits for a reset. */
  Waiting: "waiting",
  /** Blocked, at the ceiling or at its exit: confirm the swap as soon as possible. */
  Urgent: "urgent",
  /** Rising fast or close to the exit: look often. */
  Pressure: "pressure",
  /** Far from the exit and not rising: look rarely. */
  Idle: "idle",
} as const;
export type CheckReason = (typeof CheckReason)[keyof typeof CheckReason];

export type CheckIntervalParams = Pick<AutoConfig, "checkMinSeconds" | "checkMaxSeconds"> &
  Partial<Pick<AutoConfig, "measureLatencySeconds">>;

export interface CheckIntervalInput {
  /** Worst window of the active account (blocked counts as 100); null = not evaluated. */
  readonly worstPercent: number | null;
  /** Percentage at which the account leaves: the smaller of its exit percentage and the absolute ceiling. */
  readonly exitPercent: number;
  /** Pessimistic usage rate (pp/min); null = no history. */
  readonly ratePerMinute: number | null;
  readonly blocked: boolean;
  /** The decision is to wait (no destination): measuring faster would not change anything. */
  readonly waiting: boolean;
}

export interface CheckInterval {
  readonly seconds: number;
  readonly reason: CheckReason;
}

function clamp(value: number, params: CheckIntervalParams): number {
  return Math.round(Math.min(params.checkMaxSeconds, Math.max(params.checkMinSeconds, value)));
}

function paceOf(params: CheckIntervalParams): CheckPaceParams {
  return { ...params, measureLatencySeconds: params.measureLatencySeconds ?? 0 };
}

/**
 * Seconds from the start of one measurement to the start of the next, between `checkMinSeconds` and
 * `checkMaxSeconds`. Blocked, at the exit or at the ceiling: the minimum. Otherwise `intervalByDistance` (see
 * `check-pace.ts`): the maximum far from the exit, 2 min in the middle band, then shrinking to the minimum, and
 * never longer than leaves `CHECKS_BEFORE_EXIT` readings before the exit at the current rate.
 */
export function nextCheckInterval(input: CheckIntervalInput, params: CheckIntervalParams): CheckInterval {
  if (input.worstPercent === null) {
    // A failing measurement is retried calmly (one a minute, left to the job's tick): hammering it would not fix it.
    const wanted = Math.max(CLOSE_BAND_SECONDS, floorSeconds(paceOf(params)));
    return { seconds: clamp(wanted, params), reason: CheckReason.Unknown };
  }
  if (input.waiting) return { seconds: params.checkMaxSeconds, reason: CheckReason.Waiting };
  const distance = input.exitPercent - input.worstPercent;
  if (input.blocked || distance <= 0) return { seconds: params.checkMinSeconds, reason: CheckReason.Urgent };
  const seconds = intervalByDistance(distance, input.ratePerMinute, paceOf(params));
  return {
    seconds,
    reason: seconds >= params.checkMaxSeconds ? CheckReason.Idle : CheckReason.Pressure,
  };
}

/**
 * Waiting for a reset: look again just after the first account returns (`comebackAt` plus a few seconds), kept
 * between `checkMinSeconds` and `checkMaxSeconds`. A return further than the maximum is approached in steps of
 * the maximum, so the monitor never goes quiet; with no known return (or no clock) the maximum.
 */
function waitingInterval(
  decision: UnattendedDecision,
  params: CheckIntervalParams,
  now: Date | undefined,
): CheckInterval {
  if (now === undefined || decision.comebackAt === null) {
    return { seconds: params.checkMaxSeconds, reason: CheckReason.Waiting };
  }
  const untilReturn = (decision.comebackAt.getTime() - now.getTime()) / MS_PER_SECOND;
  return {
    seconds: clamp(Math.ceil(untilReturn) + RETURN_SLACK_SECONDS, params),
    reason: CheckReason.Waiting,
  };
}

/**
 * Interval after a decision: reads the exit plan; with no plan (nothing evaluated) it is `unknown`. `now` lets a
 * waiting decision line the next check up with the instant the first account returns. `holdExitPercent`: while a
 * priority holds its account the exit point is the priority's stop percent (100 by default), not the rule's.
 */
export function checkIntervalAfter(
  decision: UnattendedDecision,
  params: CheckIntervalParams,
  now?: Date,
  holdExitPercent?: number,
): CheckInterval {
  const { plan, fromWorst } = decision;
  if (decision.action === UnattendedAction.Wait) return waitingInterval(decision, params, now);
  // No destination lasts the minimum runway: the swap goes to the best of a bad lot, so look again soon.
  if (decision.followUpSoon === true) return { seconds: params.checkMinSeconds, reason: CheckReason.Urgent };
  return nextCheckInterval(
    {
      worstPercent: fromWorst?.percent ?? null,
      exitPercent:
        decision.reason === UnattendedReason.PriorityHold && holdExitPercent !== undefined
          ? holdExitPercent
          : plan === null
            ? 0
            : Math.min(plan.exitAtPercent, plan.ceilingPercent),
      ratePerMinute: plan?.ratePerMinute ?? null,
      blocked: fromWorst?.window === WorstWindow.Blocked,
      waiting: false,
    },
    params,
  );
}
