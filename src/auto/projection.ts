// Pure usage projection (see docs/SMART-SWAP.md): consumption rate of a window from the measurement history and
// the usage projected at the look-ahead horizon or at the window's reset, whichever comes first.
import type { UsageSample } from "../core/types.js";
import { effectivePercent } from "../meter/usage-math.js";
import type { AutoConfig } from "./auto-config.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;

/** `auto.json` parameters the projection reads. */
export type ProjectionParams = Pick<
  AutoConfig,
  | "projectionHorizonMinutes"
  | "projectionLookbackMinutes"
  | "projectionShortMinutes"
  | "projectionMinSpanMinutes"
  | "projectionSafetyFactor"
  | "safetyMarginPercent"
>;

export const ProjectedWindow = { FiveHour: "five-hour", Week: "week" } as const;
export type ProjectedWindow = (typeof ProjectedWindow)[keyof typeof ProjectedWindow];

interface Point {
  readonly at: number;
  readonly percent: number;
}

/** Rates in percentage points per minute; null = fewer than two points. */
export interface WindowRates {
  /** Slope over the points of the last `projectionShortMinutes` (null when they span less than `projectionMinSpanMinutes`). */
  readonly short: number | null;
  /** Slope over all points of the lookback (null when they span less than `projectionMinSpanMinutes`). */
  readonly long: number | null;
  /** Highest rate between two points at least `projectionMinSpanMinutes` apart (bursts). */
  readonly peak: number | null;
  /** Pessimistic rate: the largest of the three (floor 0), times `projectionSafetyFactor`. */
  readonly pessimistic: number | null;
}

export interface WindowProjection {
  readonly window: ProjectedWindow;
  /** Effective percentage now. */
  readonly percent: number;
  readonly rates: WindowRates;
  /** Minutes projected ahead: the horizon, or the time to the reset when that comes first. */
  readonly minutes: number;
  /** The reset comes before the horizon ends: the projection stops at it. */
  readonly endsAtReset: boolean;
  /** Percentage at the end of `minutes`. */
  readonly projected: number;
  /** Minutes until 100% at the pessimistic rate (null = not rising); can exceed the horizon. */
  readonly minutesToLimit: number | null;
  /** Rising, and reaches 100% minus the safety margin within the horizon (100% when the reset comes first). */
  readonly exceeds: boolean;
}

export interface Projection {
  readonly windows: readonly WindowProjection[];
  /** Highest projected percentage among the windows. */
  readonly percent: number;
  /** Highest pessimistic rate among the windows (pp/min). */
  readonly ratePerMinute: number;
  /** Shortest time to 100% among the windows that are rising; null = none rising. */
  readonly minutesToLimit: number | null;
  readonly exceeds: boolean;
}

interface WindowFields {
  readonly window: ProjectedWindow;
  readonly percent: number | null;
  readonly resetsAt: string | null;
}

function fieldsOf(sample: UsageSample): readonly WindowFields[] {
  return [
    {
      window: ProjectedWindow.FiveHour,
      percent: sample.fiveHourPercent,
      resetsAt: sample.fiveHourResetsAt,
    },
    { window: ProjectedWindow.Week, percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt },
  ];
}

/** Points (history + current sample) of the same window period, within the lookback, oldest to newest. */
function pointsOf(
  window: ProjectedWindow,
  current: UsageSample,
  history: readonly UsageSample[],
  now: Date,
  lookbackMinutes: number,
): readonly Point[] {
  const pick = (sample: UsageSample): WindowFields | undefined =>
    fieldsOf(sample).find((fields) => fields.window === window);
  const resetKey = (resetsAt: string | null | undefined): number | null =>
    resetsAt === null || resetsAt === undefined ? null : Date.parse(resetsAt);
  const currentKey = resetKey(pick(current)?.resetsAt);
  const byInstant = new Map<number, UsageSample>();
  for (const sample of [...history, current]) byInstant.set(Date.parse(sample.measuredAt), sample);
  const since = now.getTime() - lookbackMinutes * MS_PER_MINUTE;
  const points: Point[] = [];
  for (const [at, sample] of byInstant) {
    const fields = pick(sample);
    if (fields === undefined || at < since || at > now.getTime()) continue;
    if (fields.percent === null || resetKey(fields.resetsAt) !== currentKey) continue;
    points.push({ at, percent: fields.percent });
  }
  return points.sort((a, b) => a.at - b.at);
}

/** Slope between the first and the last point; null when there are fewer than two points or they are closer than `minSpanMs`. */
function slope(points: readonly Point[], minSpanMs: number): number | null {
  const first = points[0];
  const last = points.at(-1);
  if (first === undefined || last === undefined || points.length < 2 || last.at <= first.at) return null;
  if (last.at - first.at < minSpanMs) return null;
  return Math.max(0, (last.percent - first.percent) / ((last.at - first.at) / MS_PER_MINUTE));
}

/**
 * Highest rate of a burst: each point against the latest earlier point at least `minSpanMs` before it. Two points
 * closer than that never make a rate (one integer-percent tick 30 s apart would read as 120 pp/min).
 * null = no pair far enough apart.
 */
function peakPair(points: readonly Point[], minSpanMs: number): number | null {
  let rate: number | null = null;
  for (const [index, next] of points.entries()) {
    const previous = points
      .slice(0, index)
      .reverse()
      .find((candidate) => next.at - candidate.at >= Math.max(minSpanMs, 1));
    if (previous === undefined) continue;
    const value = (next.percent - previous.percent) / ((next.at - previous.at) / MS_PER_MINUTE);
    rate = Math.max(rate ?? 0, value);
  }
  return rate;
}

/** The three rates of a window and the pessimistic one (see `WindowRates`). Exported to be unit tested on its own. */
export function ratesOf(
  points: readonly Point[],
  now: Date,
  params: Pick<
    ProjectionParams,
    "projectionShortMinutes" | "projectionMinSpanMinutes" | "projectionSafetyFactor"
  >,
): WindowRates {
  const minSpanMs = params.projectionMinSpanMinutes * MS_PER_MINUTE;
  const shortSince = now.getTime() - params.projectionShortMinutes * MS_PER_MINUTE;
  const short = slope(
    points.filter((point) => point.at >= shortSince),
    minSpanMs,
  );
  const long = slope(points, minSpanMs);
  const peak = peakPair(points, minSpanMs);
  if (peak === null) return { short, long, peak, pessimistic: null };
  const base = Math.max(short ?? 0, long ?? 0, peak, 0);
  return { short, long, peak, pessimistic: base * params.projectionSafetyFactor };
}

/**
 * Projects each measured window of the active account to the horizon (never past the window's reset) at the
 * pessimistic rate. null = no window has a rate (not enough history).
 */
export function projectUsage(
  sample: UsageSample,
  history: readonly UsageSample[],
  params: ProjectionParams,
  now: Date,
): Projection | null {
  const windows: WindowProjection[] = [];
  for (const fields of fieldsOf(sample)) {
    const percent = effectivePercent(fields.percent, fields.resetsAt, now);
    if (percent === null) continue;
    const points = pointsOf(fields.window, sample, history, now, params.projectionLookbackMinutes);
    const rates = ratesOf(points, now, params);
    if (rates.pessimistic === null) continue;
    const resetMs = fields.resetsAt === null ? null : Date.parse(fields.resetsAt) - now.getTime();
    const untilReset = resetMs === null || resetMs <= 0 ? null : resetMs / MS_PER_MINUTE;
    const endsAtReset = untilReset !== null && untilReset < params.projectionHorizonMinutes;
    const minutes = endsAtReset ? untilReset : params.projectionHorizonMinutes;
    const projected = percent + rates.pessimistic * minutes;
    const limit = endsAtReset ? FULL_PERCENT : FULL_PERCENT - params.safetyMarginPercent;
    windows.push({
      window: fields.window,
      percent,
      rates,
      minutes,
      endsAtReset,
      projected,
      minutesToLimit: rates.pessimistic > 0 ? (FULL_PERCENT - percent) / rates.pessimistic : null,
      exceeds: rates.pessimistic > 0 && projected >= limit,
    });
  }
  if (windows.length === 0) return null;
  const limits = windows.flatMap((window) => (window.minutesToLimit === null ? [] : [window.minutesToLimit]));
  return {
    windows,
    percent: Math.max(...windows.map((window) => window.projected)),
    ratePerMinute: Math.max(...windows.map((window) => window.rates.pessimistic ?? 0)),
    minutesToLimit: limits.length === 0 ? null : Math.min(...limits),
    exceeds: windows.some((window) => window.exceeds),
  };
}
