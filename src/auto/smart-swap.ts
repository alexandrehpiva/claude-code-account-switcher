// Pure smart-swap functions (see docs/SMART-SWAP.md): exit plan, projection, tier and destination
// order, and the English sentences. No disk, no clock of its own.
import type { AccountClass, AccountId, UsageSample } from "../core/types.js";
import { formatInstantPt } from "../meter/time.js";
import { effectivePercent } from "../meter/usage-math.js";
import type { AutoConfig } from "./auto-config.js";
import {
  DestinationTier,
  type DestinationView,
  type ExitPlan,
  type WorstUsage,
  WorstWindow,
} from "./unattended-decision.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** Position of the tier in the destination order (a function, not a table: this module and `unattended-decision` import each other). */
function tierRank(tier: DestinationTier): number {
  if (tier === DestinationTier.Harvest) return 0;
  return tier === DestinationTier.BelowThreshold ? 1 : 2;
}

/** `auto.json` parameters that smart swap reads. */
export type SmartSwapParams = Pick<
  AutoConfig,
  | "thresholdPercent"
  | "nearResetFiveHourMinutes"
  | "nearResetWeekHours"
  | "nearResetCeilingPercent"
  | "minCandidateSlackPercent"
  | "projectionHorizonMinutes"
  | "projectionLookbackMinutes"
  | "harvestWeekHours"
  | "harvestMinSlackPercent"
>;

/** A measured window (5 h or week) as the decision sees it. */
export interface WindowReading {
  readonly window: typeof WorstWindow.FiveHour | typeof WorstWindow.Week;
  /** Effective percentage (0 if the reset has passed); null = not measured. */
  readonly percent: number | null;
  /** Future reset; null = unknown or already past. */
  readonly resetsAt: Date | null;
}

export function futureResetOf(resetsAt: string | null, now: Date): Date | null {
  if (resetsAt === null) return null;
  const date = new Date(resetsAt);
  return date.getTime() > now.getTime() ? date : null;
}

export function readWindows(sample: UsageSample, now: Date): readonly [WindowReading, WindowReading] {
  return [
    {
      window: WorstWindow.FiveHour,
      percent: effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now),
      resetsAt: futureResetOf(sample.fiveHourResetsAt, now),
    },
    {
      window: WorstWindow.Week,
      percent: effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now),
      resetsAt: futureResetOf(sample.weeklyResetsAt, now),
    },
  ];
}

function readingOf(sample: UsageSample, window: WorstWindow, now: Date): WindowReading | undefined {
  return readWindows(sample, now).find((reading) => reading.window === window);
}

/** When an account's headroom expires: future reset of the worst reading's window; null = unknown. */
export function slackExpiresAt(sample: UsageSample, worst: WorstUsage, now: Date): Date | null {
  return readingOf(sample, worst.window, now)?.resetsAt ?? null;
}

function resetTime(reading: WindowReading): number {
  return reading.resetsAt?.getTime() ?? Number.POSITIVE_INFINITY;
}

/**
 * Window holding the active account: among those at or above the threshold, the one with the latest future reset
 * (no known reset counts as the latest). With none at the threshold, the worst window.
 */
function limitingReading(
  readings: readonly WindowReading[],
  worst: WorstUsage,
  threshold: number,
): WindowReading | undefined {
  const holding = readings.filter((reading) => (reading.percent ?? -1) >= threshold);
  if (holding.length === 0) return readings.find((reading) => reading.window === worst.window);
  return holding.reduce((latest, reading) => (resetTime(reading) >= resetTime(latest) ? reading : latest));
}

/** Points (history + current sample) of the same window period, within the lookback, oldest to newest. */
function projectionPoints(
  window: WindowReading["window"],
  current: UsageSample,
  history: readonly UsageSample[],
  now: Date,
  lookbackMinutes: number,
): readonly { at: number; percent: number }[] {
  const fieldsOf = (sample: UsageSample) =>
    window === WorstWindow.FiveHour
      ? { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt }
      : { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt };
  const resetKey = (resetsAt: string | null): number | null =>
    resetsAt === null ? null : Date.parse(resetsAt);
  const currentKey = resetKey(fieldsOf(current).resetsAt);
  const byInstant = new Map<number, UsageSample>();
  for (const sample of [...history, current]) byInstant.set(Date.parse(sample.measuredAt), sample);
  const since = now.getTime() - lookbackMinutes * MS_PER_MINUTE;
  const points: { at: number; percent: number }[] = [];
  for (const [at, sample] of byInstant) {
    const fields = fieldsOf(sample);
    if (at < since || at > now.getTime()) continue;
    if (fields.percent === null || resetKey(fields.resetsAt) !== currentKey) continue;
    points.push({ at, percent: fields.percent });
  }
  return points.sort((a, b) => a.at - b.at);
}

/** Highest rate (percentage points per minute) between consecutive measurements; floor 0; null = fewer than 2 points. */
function peakRate(points: readonly { at: number; percent: number }[]): number | null {
  if (points.length < 2) return null;
  let rate = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const next = points[index];
    if (previous === undefined || next === undefined || next.at <= previous.at) continue;
    rate = Math.max(rate, (next.percent - previous.percent) / ((next.at - previous.at) / MS_PER_MINUTE));
  }
  return rate;
}

/**
 * Projected percentage of the active account at the horizon (not going past each window's reset), by the highest
 * pace between consecutive measurements of the same period. null = no window has a pace (not enough history).
 */
export function projectPercent(
  sample: UsageSample,
  history: readonly UsageSample[],
  params: SmartSwapParams,
  now: Date,
): number | null {
  let projected: number | null = null;
  for (const reading of readWindows(sample, now)) {
    if (reading.percent === null) continue;
    const rate = peakRate(
      projectionPoints(reading.window, sample, history, now, params.projectionLookbackMinutes),
    );
    if (rate === null) continue;
    const untilReset =
      reading.resetsAt === null ? null : (reading.resetsAt.getTime() - now.getTime()) / MS_PER_MINUTE;
    const minutes = Math.min(params.projectionHorizonMinutes, untilReset ?? params.projectionHorizonMinutes);
    const value = reading.percent + rate * minutes;
    projected = projected === null ? value : Math.max(projected, value);
  }
  return projected;
}

/** Exit plan of the active account. Blocked account: `blocked` window, leaves at the threshold, no projection. */
export function planExit(
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
  history: readonly UsageSample[],
): ExitPlan {
  if (worst.window === WorstWindow.Blocked) {
    return {
      limitingWindow: WorstWindow.Blocked,
      resetAt: null,
      nearReset: false,
      exitAtPercent: params.thresholdPercent,
      projectedPercent: null,
    };
  }
  const limiting = limitingReading(readWindows(sample, now), worst, params.thresholdPercent);
  const resetAt = limiting?.resetsAt ?? null;
  const limitMs =
    limiting?.window === WorstWindow.FiveHour
      ? params.nearResetFiveHourMinutes * MS_PER_MINUTE
      : params.nearResetWeekHours * MS_PER_HOUR;
  const nearReset = resetAt !== null && resetAt.getTime() - now.getTime() <= limitMs;
  return {
    limitingWindow: limiting?.window ?? worst.window,
    resetAt,
    nearReset,
    exitAtPercent: nearReset
      ? Math.max(params.nearResetCeilingPercent, params.thresholdPercent)
      : params.thresholdPercent,
    projectedPercent: projectPercent(sample, history, params, now),
  };
}

/** Does the projection overflow the account (100% or more) at the horizon? */
export function projectsOverflow(plan: ExitPlan): boolean {
  return plan.projectedPercent !== null && plan.projectedPercent >= FULL_PERCENT;
}

/** Does the week reset within `harvestWeekHours` with at least the harvest minimum still left in it? */
export function weekHarvestable(sample: UsageSample, params: SmartSwapParams, now: Date): boolean {
  const week = readingOf(sample, WorstWindow.Week, now);
  if (week === undefined || week.percent === null || week.resetsAt === null) return false;
  const withinHorizon = week.resetsAt.getTime() - now.getTime() <= params.harvestWeekHours * MS_PER_HOUR;
  return withinHorizon && FULL_PERCENT - week.percent >= params.harvestMinSlackPercent;
}

/** Weekly leftover (100 minus the effective usage); null = week not measured. */
export function weekSlackPercent(sample: UsageSample, now: Date): number | null {
  const percent = readingOf(sample, WorstWindow.Week, now)?.percent ?? null;
  return percent === null ? null : FULL_PERCENT - percent;
}

/** Tier of a candidate: harvest, below the threshold or above. */
export function destinationTier(
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
): DestinationTier {
  const slack = FULL_PERCENT - worst.percent;
  if (weekHarvestable(sample, params, now) && slack >= params.harvestMinSlackPercent)
    return DestinationTier.Harvest;
  return worst.percent < params.thresholdPercent
    ? DestinationTier.BelowThreshold
    : DestinationTier.AboveThreshold;
}

/** Builds a candidate's destination view (headroom, expiry and tier). */
export function destinationOf(
  accountId: AccountId,
  accountClass: AccountClass,
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
): DestinationView {
  const tier = destinationTier(sample, worst, params, now);
  const weekReset = readingOf(sample, WorstWindow.Week, now)?.resetsAt ?? null;
  return {
    accountId,
    class: accountClass,
    worst,
    slackPercent: FULL_PERCENT - worst.percent,
    slackExpiresAt: tier === DestinationTier.Harvest ? weekReset : slackExpiresAt(sample, worst, now),
    tier,
  };
}

/** Order: tier, headroom that expires first (unknown last), more headroom, preferred class, id. */
export function compareDestinations(
  preferClass: AccountClass,
): (a: DestinationView, b: DestinationView) => number {
  return (a, b) => {
    if (a.tier !== b.tier) return tierRank(a.tier) - tierRank(b.tier);
    const aExpiry = a.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const bExpiry = b.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (aExpiry !== bExpiry) return aExpiry < bExpiry ? -1 : 1;
    if (a.slackPercent !== b.slackPercent) return b.slackPercent - a.slackPercent;
    const aPreferred = a.class === preferClass;
    const bPreferred = b.class === preferClass;
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
    return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
  };
}

/**
 * Who receives the slot: the first in order that is in harvest or below the threshold, or above the threshold but
 * lighter than the active account (blocked counts as 100). The ranking is already ordered.
 */
export function pickDestination(
  ranking: readonly DestinationView[],
  activeWorst: WorstUsage,
): DestinationView | undefined {
  return ranking.find(
    (candidate) =>
      candidate.tier !== DestinationTier.AboveThreshold || candidate.worst.percent < activeWorst.percent,
  );
}

/** Does the preferred account's headroom expire before or together with the active one's? (Unknown on the active one allows the return.) */
export function expiresNotAfter(candidate: Date | null, active: Date | null): boolean {
  if (active === null) return true;
  if (candidate === null) return false;
  return candidate.getTime() <= active.getTime();
}

/** Duration in English: "less than 1 min", "18 min", "6 h", "5 days". */
export function describeDuration(ms: number): string {
  const minutes = Math.floor(ms / MS_PER_MINUTE);
  if (minutes < 1) return "less than 1 min";
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min`;
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  if (hours < HOURS_PER_DAY) return `${hours} h`;
  const days = Math.floor(hours / HOURS_PER_DAY);
  return days === 1 ? "1 day" : `${days} days`;
}

function windowLabel(window: ExitPlan["limitingWindow"]): string {
  if (window === WorstWindow.FiveHour) return "5 h window";
  if (window === WorstWindow.Week) return "week";
  return "blocked window";
}

/** "reset of the 5 h window in 18 min (<time>)" or "reset of the week far away (<time>)". */
function describeReset(plan: ExitPlan, now: Date, zone: string): string {
  const label = windowLabel(plan.limitingWindow);
  if (plan.resetAt === null) return `reset of the ${label} unknown`;
  const when = formatInstantPt(plan.resetAt, zone);
  if (!plan.nearReset) return `reset of the ${label} far away (${when})`;
  return `reset of the ${label} in ${describeDuration(plan.resetAt.getTime() - now.getTime())} (${when})`;
}

/** Sentence for an active account that stays: "reset ...: staying on it until 98%" (reset near) or "...: leaving at 90%" (far). */
export function describeStay(plan: ExitPlan, now: Date, zone: string): string {
  const verb = plan.nearReset ? "staying on it until" : "leaving at";
  return `${describeReset(plan, now, zone)}: ${verb} ${Math.round(plan.exitAtPercent)}%`;
}

/** Sentence for an active account that leaves by percentage (threshold or ceiling). */
export function describeLeave(plan: ExitPlan, now: Date, zone: string): string {
  if (!plan.nearReset) return describeStay(plan, now, zone);
  return `${describeReset(plan, now, zone)}: reached the ${Math.round(plan.exitAtPercent)}% ceiling, leaving`;
}

/** "at the pace of the latest measurements it reaches 101% in 10 min: leaving before it overflows". */
export function describeProjection(plan: ExitPlan, params: SmartSwapParams, now: Date): string {
  const projected = Math.round(plan.projectedPercent ?? 0);
  const untilReset = plan.resetAt === null ? null : plan.resetAt.getTime() - now.getTime();
  const horizonMs = params.projectionHorizonMinutes * MS_PER_MINUTE;
  const minutesMs = untilReset === null ? horizonMs : Math.min(horizonMs, untilReset);
  return `at the pace of the latest measurements it reaches ${projected}% in ${describeDuration(minutesMs)}: leaving before it overflows`;
}

/** "Swapping to personal: headroom of 62% that expires in 5 days (<time>)". */
export function describeDestination(
  destination: DestinationView,
  now: Date,
  zone: string,
  lead = "Swapping to",
): string {
  const slack = Math.round(destination.slackPercent);
  if (destination.slackExpiresAt === null) {
    return `${lead} ${destination.accountId}: headroom of ${slack}%, no known expiry time`;
  }
  const left = describeDuration(destination.slackExpiresAt.getTime() - now.getTime());
  return `${lead} ${destination.accountId}: headroom of ${slack}% that expires in ${left} (${formatInstantPt(destination.slackExpiresAt, zone)})`;
}

/** "account X has 6% leftover in the week, which resets in 6 h (<time>): will spend the leftover before it expires". */
export function describeHarvest(
  destination: DestinationView,
  weekSlack: number,
  originId: AccountId,
  now: Date,
  zone: string,
): string {
  const reset = destination.slackExpiresAt;
  const when =
    reset === null
      ? "which resets soon"
      : `which resets in ${describeDuration(reset.getTime() - now.getTime())} (${formatInstantPt(reset, zone)})`;
  return `account ${destination.accountId} has ${Math.round(weekSlack)}% leftover in the week, ${when}: will spend the leftover before it expires and then go back to ${originId}`;
}
