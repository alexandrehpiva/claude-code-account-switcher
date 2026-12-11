import type { UsageSample } from "../core/types.js";

const FULL_PERCENT = 100;

/** Does the sample carry any useful information (a window percentage or a block)? */
export function hasUsageData(sample: UsageSample): boolean {
  return sample.blocked || sample.fiveHourPercent !== null || sample.weeklyPercent !== null;
}

/** Percentage of a window right now: if its reset has already passed, the counter went back to zero. */
export function effectivePercent(percent: number | null, resetsAt: string | null, now: Date): number | null {
  if (percent === null) return null;
  if (resetsAt !== null && Date.parse(resetsAt) <= now.getTime()) return 0;
  return percent;
}

export interface BlockState {
  readonly blocked: boolean;
  /** When it comes back; null = blocked with no known time of return. */
  readonly until: Date | null;
}

/**
 * Is the account blocked now? The sample's `blocked` flag or a window at 100% counts, but only while the window's reset
 * has not passed (a past reset means a stale sample: the account is back). The return time is the reset of the
 * exhausted window; if it is unclear which one is exhausted, the nearest future reset.
 */
export function blockState(sample: UsageSample, now: Date): BlockState {
  const windows = [
    { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt },
    { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt },
  ];
  const futureResets = windows.flatMap((window) => futureReset(window.resetsAt, now));
  const full = windows.filter((window) => (window.percent ?? 0) >= FULL_PERCENT);
  const fullResets = full.flatMap((window) => futureReset(window.resetsAt, now));

  if (full.length > 0) {
    if (fullResets.length === 0 && full.every((window) => window.resetsAt === null)) {
      return { blocked: true, until: null };
    }
    return fullResets.length === 0
      ? { blocked: false, until: null }
      : { blocked: true, until: latest(fullResets) };
  }
  if (sample.blocked) {
    if (futureResets.length > 0) return { blocked: true, until: earliest(futureResets) };
    const anyReset = windows.some((window) => window.resetsAt !== null);
    return anyReset ? { blocked: false, until: null } : { blocked: true, until: null };
  }
  return { blocked: false, until: null };
}

/** Were both the 5 h and the weekly window measured? An account whose week is unknown cannot count as free. */
export function bothWindowsMeasured(sample: UsageSample): boolean {
  return sample.fiveHourPercent !== null && sample.weeklyPercent !== null;
}

/**
 * Headroom = 100 minus the usage of the tightest window (the larger of the 5 h and the weekly one). null when a
 * window was not measured: a missing week must not read as free headroom.
 */
export function headroomPercent(sample: UsageSample, now: Date): number | null {
  if (!bothWindowsMeasured(sample)) return null;
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now) ?? 0;
  const week = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now) ?? 0;
  return Math.max(0, FULL_PERCENT - Math.max(five, week));
}

/** Nearest future reset among the windows. */
export function nextReset(sample: UsageSample, now: Date): Date | null {
  const futures = [sample.fiveHourResetsAt, sample.weeklyResetsAt].flatMap((resetsAt) =>
    futureReset(resetsAt, now),
  );
  return futures.length === 0 ? null : earliest(futures);
}

function futureReset(resetsAt: string | null, now: Date): Date[] {
  if (resetsAt === null) return [];
  const date = new Date(resetsAt);
  return date.getTime() > now.getTime() ? [date] : [];
}

function earliest(dates: readonly Date[]): Date {
  return new Date(Math.min(...dates.map((date) => date.getTime())));
}

function latest(dates: readonly Date[]): Date {
  return new Date(Math.max(...dates.map((date) => date.getTime())));
}
