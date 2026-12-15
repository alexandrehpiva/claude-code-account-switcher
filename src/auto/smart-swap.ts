// Pure smart-swap functions (see docs/SMART-SWAP.md): exit plan, projection, tier and destination
// order, and the English sentences. No disk, no clock of its own.
import type { AccountClass, AccountId, UsageSample } from "../core/types.js";
import { formatInstant } from "../meter/time.js";
import { effectivePercent } from "../meter/usage-math.js";
import type { AutoConfig } from "./auto-config.js";
import { type CheckPaceParams, lookaheadMinutes } from "./check-pace.js";
import { effectiveSlack } from "./effective-slack.js";
import { projectUsage } from "./projection.js";
import {
  DestinationTier,
  type DestinationView,
  type ExitPlan,
  type WorstUsage,
  WorstWindow,
} from "./unattended-decision.js";
import { effectiveWeekWindowHours, type WeekExpiryFlag, weekExpiryActive } from "./week-expiry.js";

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
  | "minDestinationGainPercent"
  | "emergencySlackPercent"
  | "projectionHorizonMinutes"
  | "projectionLookbackMinutes"
  | "harvestWeekHours"
  | "harvestMinSlackPercent"
  | "ceilingPercent"
  | "safetyMarginPercent"
  | "projectionShortMinutes"
  | "projectionMinSpanMinutes"
  | "projectionSafetyFactor"
  | "minRunwayMinutes"
  | "weekPerFiveHourPoint"
  | "fiveHourRenewalMinutes"
  | "checkMinSeconds"
  | "checkMaxSeconds"
  | "measureLatencySeconds"
> &
  /** The switch "use the week that is about to expire" (`auto-modes.json`); absent = on. */
  WeekExpiryFlag;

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

/** Exit plan of the active account. Blocked account: `blocked` window, leaves at the threshold, no projection. */
export function planExit(
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
  history: readonly UsageSample[],
  burning = false,
): ExitPlan {
  if (worst.window === WorstWindow.Blocked) {
    return {
      limitingWindow: WorstWindow.Blocked,
      resetAt: null,
      nearReset: false,
      exitAtPercent: params.thresholdPercent,
      projectedPercent: null,
      projectionExceeds: false,
      ratePerMinute: null,
      minutesToLimit: null,
      ceilingPercent: params.ceilingPercent,
    };
  }
  const limiting = limitingReading(readWindows(sample, now), worst, params.thresholdPercent);
  const resetAt = limiting?.resetsAt ?? null;
  const limitMs =
    limiting?.window === WorstWindow.FiveHour
      ? params.nearResetFiveHourMinutes * MS_PER_MINUTE
      : effectiveWeekWindowHours(params.nearResetWeekHours) * MS_PER_HOUR;
  const nearReset = resetAt !== null && resetAt.getTime() - now.getTime() <= limitMs;
  const projection = projectUsage(sample, history, params, now);
  // An account that is being spent to the end leaves only when it is blocked: nothing short of 100% is an exit.
  const exitAtPercent = burning
    ? FULL_PERCENT
    : nearReset
      ? Math.max(params.nearResetCeilingPercent, params.thresholdPercent)
      : params.thresholdPercent;
  const lookahead = lookaheadMinutes(
    exitAtPercent - worst.percent,
    projection?.ratePerMinute ?? null,
    params as CheckPaceParams,
  );
  const reaches = reachesExitBeforeNextCheck(projection, exitAtPercent, lookahead);
  return {
    limitingWindow: limiting?.window ?? worst.window,
    resetAt,
    nearReset,
    exitAtPercent,
    lookaheadMinutes: lookahead,
    reachesExitBeforeNextCheck: reaches,
    projectedPercent: projection?.percent ?? null,
    projectionExceeds: projection?.exceeds ?? false,
    ratePerMinute: projection?.ratePerMinute ?? null,
    minutesToLimit: projection?.minutesToLimit ?? null,
    ceilingPercent: params.ceilingPercent,
  };
}

/**
 * Does a window that is still below the exit reach it, at its pessimistic rate, before the next reading is in hand
 * (`lookahead` minutes)? Then waiting for that reading would be waiting too long: leave now. A window that resets
 * before then does not count.
 */
function reachesExitBeforeNextCheck(
  projection: ReturnType<typeof projectUsage>,
  exitAtPercent: number,
  lookahead: number,
): boolean {
  if (projection === null) return false;
  return projection.windows.some((window) => {
    const rate = window.rates.pessimistic ?? 0;
    if (rate <= 0 || window.percent >= exitAtPercent) return false;
    if (window.endsAtReset && window.minutes <= lookahead) return false;
    return window.percent + rate * lookahead >= exitAtPercent;
  });
}

/**
 * How close (minutes to 100% at the pessimistic rate) the active account must be for the minimum interval between
 * swaps not to hold a move off it: the projection horizon, or the minimum runway a destination must offer if larger.
 */
export function imminentLeadMinutes(
  params: Pick<SmartSwapParams, "projectionHorizonMinutes" | "minRunwayMinutes">,
): number {
  return Math.max(params.projectionHorizonMinutes, params.minRunwayMinutes);
}

/** Is the active account projected to reach 100% within `leadMinutes`? */
export function exhaustionImminent(plan: ExitPlan, leadMinutes: number): boolean {
  return plan.minutesToLimit !== null && plan.minutesToLimit <= leadMinutes;
}

/** Does the projection reach 100% minus the safety margin inside the horizon (100% when the reset comes first)? */
export function projectsOverflow(plan: ExitPlan): boolean {
  return plan.projectionExceeds;
}

/**
 * Does the week reset within `harvestWeekHours` with at least the harvest minimum still left in it? Never when the
 * use of an expiring week is off.
 */
export function weekHarvestable(sample: UsageSample, params: SmartSwapParams, now: Date): boolean {
  if (!weekExpiryActive(params)) return false;
  const week = readingOf(sample, WorstWindow.Week, now);
  if (week === undefined || week.percent === null || week.resetsAt === null) return false;
  const withinHorizon =
    week.resetsAt.getTime() - now.getTime() <=
    effectiveWeekWindowHours(params.harvestWeekHours) * MS_PER_HOUR;
  return withinHorizon && FULL_PERCENT - week.percent >= params.harvestMinSlackPercent;
}

/**
 * Does the week reset within `harvestWeekHours` with something left in it (below 100%)? Its leftover is about to be
 * lost, so with `burnExpiring` the account is spent to the end instead of left at the threshold.
 */
export function weekExpiring(
  sample: UsageSample,
  params: Pick<SmartSwapParams, "harvestWeekHours" | "weekExpiryEnabled">,
  now: Date,
): boolean {
  if (!weekExpiryActive(params)) return false;
  const week = readingOf(sample, WorstWindow.Week, now);
  if (week === undefined || week.percent === null || week.resetsAt === null) return false;
  return (
    week.percent < FULL_PERCENT &&
    week.resetsAt.getTime() - now.getTime() <= effectiveWeekWindowHours(params.harvestWeekHours) * MS_PER_HOUR
  );
}

/** Sentence for an account that stays in use because its week is about to reset. */
export function describeBurn(sample: UsageSample, now: Date, zone: string): string {
  const week = readingOf(sample, WorstWindow.Week, now);
  const left =
    week?.percent == null ? "" : `${Math.round(FULL_PERCENT - week.percent)}% of the week is left, `;
  const reset = week?.resetsAt == null ? "" : ` at ${formatInstant(week.resetsAt, zone)}`;
  return `${left}the week resets${reset}: spending it to the end (it leaves only when blocked and comes back when its 5 h window reopens)`;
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
  // The harvest minimum is real headroom (effective slack), not just the worst window's leftover.
  const slack = effectiveSlack(sample, now, params)?.slackPercent ?? FULL_PERCENT - worst.percent;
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
  const effective = effectiveSlack(sample, now, params);
  return {
    accountId,
    class: accountClass,
    worst,
    slackPercent: effective?.slackPercent ?? FULL_PERCENT - worst.percent,
    ...(effective === null ? {} : { effectivePoints: effective.points }),
    slackExpiresAt: tier === DestinationTier.Harvest ? weekReset : slackExpiresAt(sample, worst, now),
    tier,
  };
}

/** Order: tier, headroom that expires first (unknown last), more effective headroom (5 h points, see effective-slack.ts), preferred class, id. */
export function compareDestinations(
  preferClass: AccountClass,
): (a: DestinationView, b: DestinationView) => number {
  return (a, b) => {
    if (a.tier !== b.tier) return tierRank(a.tier) - tierRank(b.tier);
    const aExpiry = a.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const bExpiry = b.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (aExpiry !== bExpiry) return aExpiry < bExpiry ? -1 : 1;
    const aPoints = a.effectivePoints ?? a.slackPercent;
    const bPoints = b.effectivePoints ?? b.slackPercent;
    if (aPoints !== bPoints) return bPoints - aPoints;
    const aPreferred = a.class === preferClass;
    const bPreferred = b.class === preferClass;
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
    return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
  };
}

/**
 * Who receives the slot: the first in order that is in harvest or below the threshold, or above the threshold but
 * lighter than the active account by at least `minGainPercent` points (blocked counts as 100; an emergency passes 0).
 * The ranking is already ordered.
 */
export function pickDestination(
  ranking: readonly DestinationView[],
  activeWorst: WorstUsage,
  minGainPercent = 0,
): DestinationView | undefined {
  return ranking.find(
    (candidate) =>
      candidate.tier !== DestinationTier.AboveThreshold ||
      (candidate.worst.percent < activeWorst.percent &&
        activeWorst.percent - candidate.worst.percent >= minGainPercent),
  );
}

/** Does the preferred account's headroom expire before or together with the active one's? (Unknown on the active one allows the return.) */
export function expiresNotAfter(candidate: Date | null, active: Date | null): boolean {
  if (active === null) return true;
  if (candidate === null) return false;
  return candidate.getTime() <= active.getTime();
}

/** Percentage for a sentence: rounded, except just under 100 where one decimal keeps 99.6% from reading as 100%. */
export function percentLabel(percent: number): string {
  const justUnderFull = percent >= FULL_PERCENT - 1 && percent < FULL_PERCENT;
  return String(justUnderFull ? Math.round(percent * 10) / 10 : Math.round(percent));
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
  const when = formatInstant(plan.resetAt, zone);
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

/** "at the pace of the latest measurements it reaches 101% in 10 min (about 4 min to 100%): leaving before it overflows". */
export function describeProjection(plan: ExitPlan, params: SmartSwapParams, now: Date): string {
  if (plan.reachesExitBeforeNextCheck === true) {
    const seconds = Math.round((plan.lookaheadMinutes ?? 0) * 60);
    return `at the pace of the latest measurements it reaches the ${Math.round(plan.exitAtPercent)}% exit within ${seconds} s, before the next reading: leaving now`;
  }
  const projected = Math.round(plan.projectedPercent ?? 0);
  const untilReset = plan.resetAt === null ? null : plan.resetAt.getTime() - now.getTime();
  const horizonMs = params.projectionHorizonMinutes * MS_PER_MINUTE;
  const minutesMs = untilReset === null ? horizonMs : Math.min(horizonMs, untilReset);
  const lead =
    plan.minutesToLimit === null
      ? ""
      : ` (about ${describeDuration(plan.minutesToLimit * MS_PER_MINUTE)} to 100%)`;
  return `at the pace of the latest measurements it reaches ${projected}% in ${describeDuration(minutesMs)}${lead}: leaving before it overflows`;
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
  return `${lead} ${destination.accountId}: headroom of ${slack}% that expires in ${left} (${formatInstant(destination.slackExpiresAt, zone)})`;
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
      : `which resets in ${describeDuration(reset.getTime() - now.getTime())} (${formatInstant(reset, zone)})`;
  return `account ${destination.accountId} has ${Math.round(weekSlack)}% leftover in the week, ${when}: will spend the leftover before it expires and then go back to ${originId}`;
}
