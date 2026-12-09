// Capacity-aware destination choice (see docs/SMART-SWAP.md, "Capacity and runway"). Percentages of different
// plans are not the same number of tokens, so each candidate is judged by its runway: the minutes until its
// tightest window reaches 100% under the load the active account is carrying now, expressed in the candidate's own
// percent units. Pure: no disk, no clock of its own, no randomness.
import type { AccountId, UsageSample } from "../core/types.js";
import { effectivePercent } from "../meter/usage-math.js";
import { ProjectedWindow, type ProjectionParams, projectUsage } from "./projection.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 86_400_000;
/** A rate is measured over at least this many minutes (one-point percentages make shorter spans noisy). */
const PROFILE_SPAN_MINUTES = 3;
/** The profile of an account counts as learned from this many rising spans. */
export const MIN_PROFILE_OBSERVATIONS = 6;
/** A stored profile older than this (ms) is ignored. */
export const PROFILE_MAX_AGE_MS = 7 * MS_PER_DAY;
const P90 = 0.9;
/** A learned ratio is kept inside this band: a wild ratio is a sign of unrepresentative history. */
const MIN_LEARNED_RATIO = 0.1;
const MAX_LEARNED_RATIO = 10;

/** How fast an account burned its 5 h window while it was being used (percentage points per minute). */
export interface BurnProfile {
  /** Highest rate seen over a span of at least a few minutes. */
  readonly peakPerMinute: number;
  /** 90th percentile of the rising spans. */
  readonly p90PerMinute: number;
  /** Number of rising spans behind the numbers. */
  readonly observations: number;
  /** When it was last learned (ISO). */
  readonly updatedAt: string;
}

function resetKey(sample: UsageSample): string {
  return sample.fiveHourResetsAt ?? "";
}

/**
 * Burn profile of an account from its measurement history: for each measurement, the rate over the latest earlier
 * measurement at least `PROFILE_SPAN_MINUTES` before it, within the same 5 h period; the rising ones are the
 * observations. null = nothing rising was observed.
 */
export function learnBurnProfile(samples: readonly UsageSample[], now: Date): BurnProfile | null {
  const byPeriod = new Map<string, { at: number; percent: number }[]>();
  for (const sample of samples) {
    if (sample.fiveHourPercent === null) continue;
    const points = byPeriod.get(resetKey(sample)) ?? [];
    points.push({ at: Date.parse(sample.measuredAt), percent: sample.fiveHourPercent });
    byPeriod.set(resetKey(sample), points);
  }
  const rates: number[] = [];
  const span = PROFILE_SPAN_MINUTES * MS_PER_MINUTE;
  for (const points of byPeriod.values()) {
    points.sort((a, b) => a.at - b.at);
    for (const [index, point] of points.entries()) {
      const earlier = points
        .slice(0, index)
        .reverse()
        .find((candidate) => point.at - candidate.at >= span);
      if (earlier === undefined) continue;
      const rate = (point.percent - earlier.percent) / ((point.at - earlier.at) / MS_PER_MINUTE);
      if (rate > 0) rates.push(rate);
    }
  }
  if (rates.length === 0) return null;
  rates.sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(P90 * rates.length));
  return {
    peakPerMinute: rates.at(-1) ?? 0,
    p90PerMinute: rates[rank - 1] ?? 0,
    observations: rates.length,
    updatedAt: now.toISOString(),
  };
}

/**
 * The profile behind more observations wins (a tie goes to the fresh one): a short recent history must not replace
 * a richer stored profile. Without a fresh profile the stored one stays (an idle account keeps its memory); a kept
 * profile keeps its own `updatedAt`, so it still ages out after `PROFILE_MAX_AGE_MS`.
 */
export function mergeBurnProfile(
  stored: BurnProfile | undefined,
  fresh: BurnProfile | null,
): BurnProfile | null {
  if (fresh === null) return stored ?? null;
  if (stored !== undefined && stored.observations > fresh.observations) return stored;
  return fresh;
}

/** A profile that is too old counts as unknown. */
export function freshProfile(profile: BurnProfile | undefined | null, now: Date): BurnProfile | null {
  if (profile === undefined || profile === null) return null;
  return now.getTime() - Date.parse(profile.updatedAt) > PROFILE_MAX_AGE_MS ? null : profile;
}

/**
 * Relative size of the 5 h window by plan label (tokens per percentage point; Pro = 1). A prior only: it is replaced
 * by a learned ratio when both accounts have observations, and by `capacityWeights` in auto.json.
 */
const PLAN_PRIOR: Readonly<Record<string, number>> = {
  free: 0.5,
  pro: 1,
  team: 1.25,
  enterprise: 1.25,
  max: 5,
  max5x: 5,
  max20x: 20,
};

/** Plan prior of a registry plan label; null = unknown label or no label. */
export function planPrior(plan: string | null): number | null {
  if (plan === null) return null;
  return PLAN_PRIOR[plan.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? null;
}

export const RatioSource = {
  /** Both accounts have a `capacityWeights` entry. */
  Override: "override",
  /** Both accounts have a learned burn profile. */
  Learned: "learned",
  /** From the plan labels (and the overrides present), unknown counting as 1. */
  PlanPrior: "plan-prior",
  /** Nothing known on either side: assumed equal. */
  Assumed: "assumed-equal",
} as const;
export type RatioSource = (typeof RatioSource)[keyof typeof RatioSource];

/** What is known about the size of an account's windows. */
export interface AccountCapacity {
  readonly accountId: AccountId;
  readonly plan: string | null;
  /** `capacityWeights` entry of auto.json. */
  readonly weightOverride: number | null;
  readonly profile: BurnProfile | null;
}

export interface CapacityRatio {
  /** Percentage points of the destination that one percentage point of the active account turns into. */
  readonly ratio: number;
  readonly source: RatioSource;
}

function weightOf(account: AccountCapacity): { weight: number; known: boolean } {
  if (account.weightOverride !== null) return { weight: account.weightOverride, known: true };
  const prior = planPrior(account.plan);
  return prior === null ? { weight: 1, known: false } : { weight: prior, known: true };
}

/**
 * Size ratio between the active account and a candidate. One percentage point of the active account is
 * `weight(active)` tokens, which is `weight(active) / weight(candidate)` points of the candidate. Order of
 * preference: overrides on both, learned profiles on both (`weight` is inversely proportional to the typical burn
 * rate), plan labels, equal.
 */
export function capacityRatio(active: AccountCapacity, candidate: AccountCapacity): CapacityRatio {
  if (active.weightOverride !== null && candidate.weightOverride !== null) {
    return { ratio: active.weightOverride / candidate.weightOverride, source: RatioSource.Override };
  }
  const learnedA = learnedRate(active);
  const learnedC = learnedRate(candidate);
  if (learnedA !== null && learnedC !== null) {
    const ratio = Math.min(MAX_LEARNED_RATIO, Math.max(MIN_LEARNED_RATIO, learnedC / learnedA));
    return { ratio, source: RatioSource.Learned };
  }
  const a = weightOf(active);
  const c = weightOf(candidate);
  return {
    ratio: a.weight / c.weight,
    source: a.known || c.known ? RatioSource.PlanPrior : RatioSource.Assumed,
  };
}

function learnedRate(account: AccountCapacity): number | null {
  const profile = account.profile;
  if (profile === null || profile.observations < MIN_PROFILE_OBSERVATIONS || profile.p90PerMinute <= 0) {
    return null;
  }
  return profile.p90PerMinute;
}

export const LoadSource = {
  /** The pessimistic rate of the active account's projection. */
  Measured: "measured",
  /** The candidate's own burn profile: the typical pace of the owner on that account (already in its own points). */
  CandidateProfile: "candidate-profile",
  /** The burn profile of the active account, converted by the size ratio. */
  ActiveProfile: "active-profile",
  /** The configured conservative floor (`unknownLoadPercentPerMinute`), in the candidate's own points. */
  DefaultFloor: "default-floor",
} as const;
export type LoadSource = (typeof LoadSource)[keyof typeof LoadSource];

/** The load the active account carries, per window, in the active account's own percentage points per minute. */
export interface ActiveLoad {
  readonly fiveHour: number | null;
  readonly week: number | null;
  /** Where the 5 h rate comes from (see `LoadSource`). */
  readonly source: LoadSource;
}

/**
 * Measured load of the active account: the pessimistic rate of each window (the projection's). null = no rate is
 * known for either window (no history yet). A flat account (stopped at the ceiling, blocked, or idle) has a rate of
 * zero or none: that says nothing about the work the owner has open, so `loadForCandidate` completes it.
 */
export function activeLoadOf(
  sample: UsageSample,
  history: readonly UsageSample[],
  params: ProjectionParams,
  now: Date,
): ActiveLoad | null {
  const projection = projectUsage(sample, history, params, now);
  const rateOf = (window: ProjectedWindow): number | null =>
    projection?.windows.find((entry) => entry.window === window)?.rates.pessimistic ?? null;
  const five = rateOf(ProjectedWindow.FiveHour);
  const week = rateOf(ProjectedWindow.Week);
  if (five === null && week === null) return null;
  return { fiveHour: five, week, source: LoadSource.Measured };
}

/** A profile counts as the owner's typical pace on a candidate from this many rising observations. */
export const MIN_CANDIDATE_PROFILE_OBSERVATIONS = 3;
/** The active account's profile stands in for an unknown load from this many rising observations. */
export const MIN_ACTIVE_PROFILE_OBSERVATIONS = 2;

function usableProfileRate(profile: BurnProfile | null, minObservations: number): number | null {
  if (profile === null || profile.observations < minObservations || profile.p90PerMinute <= 0) return null;
  return profile.p90PerMinute;
}

export interface LoadFallbackInput {
  readonly active: AccountCapacity;
  readonly candidate: AccountCapacity;
  readonly ratio: CapacityRatio;
  /** Conservative floor in the candidate's 5 h points per minute (0 = no floor). */
  readonly floorPerMinute: number;
  /** Sessions are open (or could not be listed): the owner has work that would follow the slot. */
  readonly sessionsOpen: boolean;
}

/**
 * The load a candidate would carry. A measured rising 5 h rate wins. Otherwise (unknown, flat, stopped at the ceiling)
 * the first of these applies: (a) the candidate's own p90 burn, which is the owner's typical pace on that account and
 * is already in its points; (b) the active account's profile, converted by the size ratio; (c) the configured floor,
 * only when sessions are open, so that a really idle account does not invent a risk. A weekly rate is kept as measured.
 */
export function loadForCandidate(measured: ActiveLoad | null, input: LoadFallbackInput): ActiveLoad | null {
  if (measured !== null && measured.fiveHour !== null && measured.fiveHour > 0) return measured;
  const week = measured?.week ?? null;
  const own = usableProfileRate(input.candidate.profile, MIN_CANDIDATE_PROFILE_OBSERVATIONS);
  if (own !== null) {
    return { fiveHour: own / input.ratio.ratio, week, source: LoadSource.CandidateProfile };
  }
  const activeRate = usableProfileRate(input.active.profile, MIN_ACTIVE_PROFILE_OBSERVATIONS);
  if (activeRate !== null) return { fiveHour: activeRate, week, source: LoadSource.ActiveProfile };
  if (input.sessionsOpen && input.floorPerMinute > 0) {
    return { fiveHour: input.floorPerMinute / input.ratio.ratio, week, source: LoadSource.DefaultFloor };
  }
  return measured;
}

/** Runway of a candidate under the current load. */
export interface RunwayEstimate {
  /** Minutes until the tightest window reaches 100%; null = it would not run out at this load (flat, or it resets first). */
  readonly minutes: number | null;
  /** The window that runs out first; null when `minutes` is null. */
  readonly window: ProjectedWindow | null;
  /** The load in the candidate's 5 h percentage points per minute. */
  readonly loadPerMinute: number;
  readonly ratio: number;
  readonly source: RatioSource;
  /** Where the load comes from: measured, or estimated from a profile or the floor. */
  readonly loadSource: LoadSource;
}

/**
 * Minutes until a candidate's tightest window reaches 100% when the active account's load moves to it. Each window:
 * `(100 - effective percent) / (load * ratio)`; a window that resets before that does not bind. Weekly load is
 * scaled by the same ratio as the 5 h one (plans scale both windows).
 */
export function estimateRunway(
  sample: UsageSample,
  now: Date,
  load: ActiveLoad,
  ratio: CapacityRatio,
): RunwayEstimate {
  const windows = [
    {
      window: ProjectedWindow.FiveHour,
      percent: effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now),
      resetsAt: sample.fiveHourResetsAt,
      rate: load.fiveHour,
    },
    {
      window: ProjectedWindow.Week,
      percent: effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now),
      resetsAt: sample.weeklyResetsAt,
      rate: load.week,
    },
  ];
  let best: { window: ProjectedWindow; minutes: number } | null = null;
  for (const entry of windows) {
    if (entry.percent === null || entry.rate === null || entry.rate <= 0) continue;
    const minutes = Math.max(0, (FULL_PERCENT - entry.percent) / (entry.rate * ratio.ratio));
    const untilReset =
      entry.resetsAt === null ? null : (Date.parse(entry.resetsAt) - now.getTime()) / MS_PER_MINUTE;
    if (untilReset !== null && untilReset > 0 && untilReset < minutes) continue;
    if (best === null || minutes < best.minutes) best = { window: entry.window, minutes };
  }
  return {
    minutes: best?.minutes ?? null,
    window: best?.window ?? null,
    loadPerMinute: (load.fiveHour ?? 0) * ratio.ratio,
    ratio: ratio.ratio,
    source: ratio.source,
    loadSource: load.source,
  };
}

/** Does the candidate last at least `minRunwayMinutes` (unknown or unbounded counts as lasting)? */
export function lastsLongEnough(
  runway: RunwayEstimate | null | undefined,
  minRunwayMinutes: number,
): boolean {
  return (
    runway === null || runway === undefined || runway.minutes === null || runway.minutes >= minRunwayMinutes
  );
}

interface WithRunway {
  readonly runway?: RunwayEstimate | null;
}

export interface CapacityOrder<T> {
  /** Eligible candidates in the order to try. */
  readonly ordered: readonly T[];
  /** Candidates that were ahead of the chosen one but would not last long enough. */
  readonly skipped: readonly T[];
  /** Candidates exist and none lasts long enough: the first of `ordered` is the one that lasts longest. */
  readonly noneLasts: boolean;
}

function runwayMinutes(candidate: WithRunway): number {
  return candidate.runway?.minutes ?? Number.POSITIVE_INFINITY;
}

/**
 * Orders eligible candidates (already in destination order) by capacity. Those that last at least the minimum keep
 * their order (the deadline order); the ones that do not come after them, longest runway first. When none lasts,
 * the longest runway goes first.
 */
export function orderByRunway<T extends WithRunway>(
  eligible: readonly T[],
  minRunwayMinutes: number,
): CapacityOrder<T> {
  const lasting = eligible.filter((candidate) => lastsLongEnough(candidate.runway, minRunwayMinutes));
  const short = eligible
    .filter((candidate) => !lastsLongEnough(candidate.runway, minRunwayMinutes))
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => runwayMinutes(b.candidate) - runwayMinutes(a.candidate) || a.index - b.index)
    .map((entry) => entry.candidate);
  const ordered = [...lasting, ...short];
  const first = lasting[0];
  const firstIndex = first === undefined ? -1 : eligible.indexOf(first);
  return {
    ordered,
    skipped:
      first === undefined
        ? []
        : eligible.slice(0, firstIndex).filter((candidate) => !lasting.includes(candidate)),
    noneLasts: eligible.length > 0 && lasting.length === 0,
  };
}

const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** "about 12 min", "about 3 h", "more than a day". */
export function describeRunwayMinutes(minutes: number): string {
  if (minutes < 1) return "less than 1 min";
  if (minutes < MINUTES_PER_HOUR) return `about ${Math.round(minutes)} min`;
  if (minutes < HOURS_PER_DAY * MINUTES_PER_HOUR) return `about ${Math.round(minutes / MINUTES_PER_HOUR)} h`;
  return "more than a day";
}

/** Where an estimated (not measured) load comes from, for a sentence; null = measured. */
export function describeLoadBasis(runway: RunwayEstimate): string | null {
  const perMinute = Math.round(runway.loadPerMinute * 10) / 10;
  const rate = `${perMinute} ${perMinute === 1 ? "point" : "points"} per minute`;
  if (runway.loadSource === LoadSource.CandidateProfile) {
    return `estimated from its own recent burn (about ${rate})`;
  }
  if (runway.loadSource === LoadSource.ActiveProfile) {
    return `estimated from the recent burn of the account it replaces (about ${rate} on this window)`;
  }
  if (runway.loadSource === LoadSource.DefaultFloor) {
    return `estimated from a conservative assumed load of ${rate}, because no load is known`;
  }
  return null;
}

/**
 * "it should last about 12 min under the current load" / "it is not expected to run out under the current load". An
 * estimate that comes from a profile or the floor says so instead of "the current load", and is never worded as a promise.
 */
export function describeRunway(
  runway: RunwayEstimate | null | undefined,
  verb: "should" | "will" = "should",
): string | null {
  if (runway === null || runway === undefined) return null;
  const basis = describeLoadBasis(runway);
  const where = basis === null ? " under the current load" : `, ${basis}`;
  if (runway.minutes === null) return `it is not expected to run out${where}`;
  return `it ${verb} last ${describeRunwayMinutes(runway.minutes)}${where}`;
}
