// A usage-limit rejection sticks until the window that rejected it resets. `/usage` often still reports
// headroom after Claude Code has already been refused (a 429, a rate_limit_event with status rejected), and
// that stale headroom was sending the slot back onto the account that had just run out. The hold lives in
// auto-state.json. A later reading only clears it when that same window's reset moves forward.
import type { AccountId, UsageSample } from "../core/types.js";
import { blockState } from "../meter/usage-math.js";

export const ObservedWindow = { FiveHour: "five-hour", Week: "week" } as const;
export type ObservedWindow = (typeof ObservedWindow)[keyof typeof ObservedWindow];

export interface ObservedRejection {
  readonly accountId: AccountId;
  readonly at: string;
  readonly until: string;
  readonly window: ObservedWindow;
}

export interface NextHolds {
  readonly holds: readonly ObservedRejection[];
  /** Holds that were created or extended on this pass. */
  readonly added: readonly ObservedRejection[];
}

export interface NextHoldsInput {
  readonly previous: readonly ObservedRejection[];
  readonly now: Date;
  /** Account that just produced a usage limit. null = this run saw none. */
  readonly limitAccountId: AccountId | null;
  /** `resetsAt` from the transcript record, when it names one. */
  readonly limitResetsAt: string | null;
  /** Window named by the transcript (`five_hour` / `seven_day` already mapped). null = infer from the sample. */
  readonly limitWindow: ObservedWindow | null;
  /**
   * A transcript limit only sticks when the fresh reading is already at or above this. A client can report a
   * limit while the account still has room; that report must not block it.
   */
  readonly thresholdPercent: number;
  readonly samples: readonly UsageSample[];
}

const FULL_PERCENT = 100;

/** Maps a transcript `rateLimitType` onto a window. Anything else is unknown. */
export function observedWindowOf(rateLimitType: string | null): ObservedWindow | null {
  if (rateLimitType === "five_hour") return ObservedWindow.FiveHour;
  if (rateLimitType === "seven_day") return ObservedWindow.Week;
  return null;
}

/**
 * Holds still in force, plus any this run must add: the account that just hit a limit, and any sample whose
 * window is already at 100% or flagged blocked. A hold drops when its `until` has passed or a fresh sample
 * shows that same window's reset moved past `until` (the window rolled). A weekly reset that was already
 * later does not clear a 5 h hold.
 */
export function nextObservedRejections(input: NextHoldsInput): NextHolds {
  const added: ObservedRejection[] = [];
  let holds = input.previous.filter((hold) => stillCurrent(hold, input.samples, input.now));
  if (input.limitAccountId !== null) {
    const sample = input.samples.find((entry) => entry.accountId === input.limitAccountId);
    const window = input.limitWindow ?? inferWindow(sample, input.now);
    const until =
      futureIso(input.limitResetsAt, input.now) ??
      (window === null || sample === undefined ? null : futureIso(resetOf(sample, window), input.now));
    const percent =
      window === null || sample === undefined
        ? null
        : window === ObservedWindow.FiveHour
          ? sample.fiveHourPercent
          : sample.weeklyPercent;
    const tight = sample?.blocked === true || (percent ?? 0) >= input.thresholdPercent;
    if (tight && window !== null && until !== null) {
      holds = upsert(holds, pin(input.limitAccountId, input.now, until, window), added);
    }
  }
  for (const sample of input.samples) {
    for (const window of [ObservedWindow.FiveHour, ObservedWindow.Week]) {
      const percent = window === ObservedWindow.FiveHour ? sample.fiveHourPercent : sample.weeklyPercent;
      const until = futureIso(resetOf(sample, window), input.now);
      if ((percent ?? 0) >= FULL_PERCENT && until !== null) {
        holds = upsert(holds, pin(sample.accountId, input.now, until, window), added);
      }
    }
    if (!sample.blocked) continue;
    const block = blockState(sample, input.now);
    if (!block.blocked || block.until === null) continue;
    const window = windowMatching(sample, block.until);
    if (window === null) continue;
    holds = upsert(holds, pin(sample.accountId, input.now, block.until.toISOString(), window), added);
  }
  return { holds, added };
}

/**
 * Usage the decision and the vault heal must see: an account with a hold in force is blocked on that window,
 * even when the raw reading still shows headroom. Readings are not mutated; the history keeps the raw sample.
 * An account with a hold and no reading gets a blocked sample so an old history entry cannot stand in as free.
 */
export function applyObservedRejections(
  usage: ReadonlyMap<AccountId, UsageSample>,
  holds: readonly ObservedRejection[],
  now: Date,
): Map<AccountId, UsageSample> {
  const next = new Map(usage);
  for (const hold of holds) {
    if (Date.parse(hold.until) <= now.getTime()) continue;
    const current = next.get(hold.accountId);
    next.set(hold.accountId, current === undefined ? blockedSample(hold, now) : withHold(current, hold));
  }
  return next;
}

function pin(accountId: AccountId, now: Date, until: string, window: ObservedWindow): ObservedRejection {
  return { accountId, at: now.toISOString(), until, window };
}

function stillCurrent(hold: ObservedRejection, samples: readonly UsageSample[], now: Date): boolean {
  if (Date.parse(hold.until) <= now.getTime()) return false;
  const sample = samples.find((entry) => entry.accountId === hold.accountId);
  if (sample === undefined) return true;
  const resetsAt = resetOf(sample, hold.window);
  if (resetsAt === null) return true;
  return Date.parse(resetsAt) <= Date.parse(hold.until);
}

function upsert(
  holds: readonly ObservedRejection[],
  next: ObservedRejection,
  added: ObservedRejection[],
): ObservedRejection[] {
  const index = holds.findIndex((hold) => hold.accountId === next.accountId && hold.window === next.window);
  if (index < 0) {
    added.push(next);
    return [...holds, next];
  }
  const current = holds[index];
  if (current === undefined || Date.parse(next.until) <= Date.parse(current.until)) return [...holds];
  const copy = [...holds];
  copy[index] = next;
  added.push(next);
  return copy;
}

function inferWindow(sample: UsageSample | undefined, now: Date): ObservedWindow | null {
  if (sample === undefined) return null;
  const five = futureIso(sample.fiveHourResetsAt, now) === null ? -1 : (sample.fiveHourPercent ?? -1);
  const week = futureIso(sample.weeklyResetsAt, now) === null ? -1 : (sample.weeklyPercent ?? -1);
  if (five < 0 && week < 0) return null;
  return week > five ? ObservedWindow.Week : ObservedWindow.FiveHour;
}

function resetOf(sample: UsageSample, window: ObservedWindow): string | null {
  return window === ObservedWindow.FiveHour ? sample.fiveHourResetsAt : sample.weeklyResetsAt;
}

function futureIso(value: string | null, now: Date): string | null {
  if (value === null) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at > now.getTime() ? new Date(at).toISOString() : null;
}

/** The window whose reset is the block's return time; the 5 h one wins a tie. */
function windowMatching(sample: UsageSample, until: Date): ObservedWindow | null {
  const target = until.getTime();
  if (sample.fiveHourResetsAt !== null && Date.parse(sample.fiveHourResetsAt) === target) {
    return ObservedWindow.FiveHour;
  }
  if (sample.weeklyResetsAt !== null && Date.parse(sample.weeklyResetsAt) === target) {
    return ObservedWindow.Week;
  }
  return null;
}

function withHold(sample: UsageSample, hold: ObservedRejection): UsageSample {
  if (hold.window === ObservedWindow.FiveHour) {
    return {
      ...sample,
      blocked: true,
      fiveHourPercent: Math.max(sample.fiveHourPercent ?? 0, FULL_PERCENT),
      fiveHourResetsAt: sample.fiveHourResetsAt ?? hold.until,
    };
  }
  return {
    ...sample,
    blocked: true,
    weeklyPercent: Math.max(sample.weeklyPercent ?? 0, FULL_PERCENT),
    weeklyResetsAt: sample.weeklyResetsAt ?? hold.until,
  };
}

function blockedSample(hold: ObservedRejection, now: Date): UsageSample {
  const five = hold.window === ObservedWindow.FiveHour;
  return {
    accountId: hold.accountId,
    measuredAt: now.toISOString(),
    source: "rate-limit-header",
    fiveHourPercent: five ? FULL_PERCENT : 0,
    fiveHourResetsAt: five ? hold.until : null,
    weeklyPercent: five ? 0 : FULL_PERCENT,
    weeklyResetsAt: five ? null : hold.until,
    blocked: true,
  };
}
