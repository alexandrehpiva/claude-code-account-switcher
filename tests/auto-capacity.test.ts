import { describe, expect, it } from "vitest";
import {
  type AccountCapacity,
  type ActiveLoad,
  activeLoadOf,
  type BurnProfile,
  capacityRatio,
  describeRunway,
  describeRunwayMinutes,
  estimateRunway,
  freshProfile,
  LoadSource,
  lastsLongEnough,
  learnBurnProfile,
  loadForCandidate,
  MIN_ACTIVE_PROFILE_OBSERVATIONS,
  MIN_CANDIDATE_PROFILE_OBSERVATIONS,
  MIN_PROFILE_OBSERVATIONS,
  mergeBurnProfile,
  orderByRunway,
  PROFILE_MAX_AGE_MS,
  planPrior,
  RatioSource,
} from "../src/auto/capacity.js";
import { ProjectedWindow } from "../src/auto/projection.js";
import type { UsageSample } from "../src/core/types.js";
import { at, HOUR, MIN, NOW, NOW_MS, sample } from "./auto-decision-support.js";

const FIVE_RESET = at(2 * HOUR);
const PARAMS = {
  projectionHorizonMinutes: 10,
  projectionLookbackMinutes: 30,
  projectionShortMinutes: 5,
  projectionMinSpanMinutes: 2,
  projectionSafetyFactor: 1.25,
  safetyMarginPercent: 3,
};

/** One measurement per minute, rising `perMinute` points per minute, ending at `endPercent` now. */
function rising(endPercent: number, perMinute: number, minutes: number, id = "a"): UsageSample[] {
  return Array.from({ length: minutes + 1 }, (_, index) => {
    const back = minutes - index;
    return sample(id, {
      five: endPercent - perMinute * back,
      fiveReset: FIVE_RESET,
      week: 10,
      weekReset: at(3 * 24 * HOUR),
      measuredAt: at(-back * MIN),
    });
  });
}

function profile(p90: number, observations = MIN_PROFILE_OBSERVATIONS, updatedAt = NOW): BurnProfile {
  return { peakPerMinute: p90 * 1.5, p90PerMinute: p90, observations, updatedAt };
}

function capacity(id: string, extra: Partial<AccountCapacity> = {}): AccountCapacity {
  return { accountId: id, plan: null, weightOverride: null, profile: null, ...extra };
}

describe("learnBurnProfile", () => {
  it("given a steady rise of 2 points per minute, when it learns, then peak and p90 are 2 and there are observations", () => {
    // When
    const learned = learnBurnProfile(rising(60, 2, 12), new Date(NOW));
    // Then
    expect(learned?.peakPerMinute).toBeCloseTo(2, 5);
    expect(learned?.p90PerMinute).toBeCloseTo(2, 5);
    expect(learned?.observations).toBeGreaterThanOrEqual(MIN_PROFILE_OBSERVATIONS);
    expect(learned?.updatedAt).toBe(NOW);
  });

  it("given a flat history, when it learns, then there is no profile", () => {
    expect(learnBurnProfile(rising(30, 0, 10), new Date(NOW))).toBeNull();
    expect(learnBurnProfile([], new Date(NOW))).toBeNull();
  });

  it("given a burst after a calm stretch, when it learns, then the peak is above the p90 of the calm spans", () => {
    // Given: 20 calm minutes at 0.5/min, then 4 minutes at 5/min
    const calm = rising(30, 0.5, 20).map((entry, index) => ({
      ...entry,
      measuredAt: at((index - 24) * MIN),
    }));
    const burst = rising(50, 5, 4).slice(1);
    // When
    const learned = learnBurnProfile([...calm, ...burst], new Date(NOW));
    // Then
    expect(learned?.peakPerMinute).toBeGreaterThan(3);
    expect(learned?.p90PerMinute).toBeLessThanOrEqual(learned?.peakPerMinute ?? 0);
  });

  it("given measurements of two different 5 h periods, when it learns, then a drop at the reset is not a rate", () => {
    // Given: the second period starts lower; only rises inside a period count
    const first = rising(80, 1, 5);
    const second = rising(10, 0, 5).map((entry) => ({ ...entry, fiveHourResetsAt: at(5 * HOUR) }));
    // When
    const learned = learnBurnProfile([...first, ...second], new Date(NOW));
    // Then
    expect(learned?.peakPerMinute).toBeCloseTo(1, 5);
  });

  it("given measurements without a 5 h percentage, when it learns, then they are ignored", () => {
    const blank = sample("a", { five: null, week: 10, weekReset: at(HOUR) });
    expect(learnBurnProfile([blank], new Date(NOW))).toBeNull();
  });
});

describe("profile memory", () => {
  it("given a fresh profile with at least as many observations as the stored one, when merged, then the fresh one wins", () => {
    const stored = profile(1);
    const fresh = profile(3);
    expect(mergeBurnProfile(stored, fresh)).toBe(fresh);
    expect(mergeBurnProfile(undefined, fresh)).toBe(fresh);
    expect(mergeBurnProfile(stored, null)).toBe(stored);
    expect(mergeBurnProfile(undefined, null)).toBeNull();
  });

  it("given a fresh profile built from fewer observations than a richer stored one, when merged, then the richer stored one is kept", () => {
    // Given: 30 observations stored, a fresh one from only 2 rising spans
    const stored = { ...profile(2), observations: 30 };
    const fresh = { ...profile(5), observations: 2 };
    // Then
    expect(mergeBurnProfile(stored, fresh)).toBe(stored);
  });

  it("given a profile older than the maximum age, when checked, then it counts as unknown", () => {
    // Given
    const old = profile(2, 10, new Date(NOW_MS - PROFILE_MAX_AGE_MS - MIN).toISOString());
    // Then
    expect(freshProfile(old, new Date(NOW))).toBeNull();
    expect(freshProfile(profile(2), new Date(NOW))).not.toBeNull();
    expect(freshProfile(undefined, new Date(NOW))).toBeNull();
    expect(freshProfile(null, new Date(NOW))).toBeNull();
  });
});

describe("plan prior and capacity ratio", () => {
  it("given plan labels, when read, then known plans have a size and unknown ones none", () => {
    expect(planPrior("pro")).toBe(1);
    expect(planPrior("Max 5x")).toBe(5);
    expect(planPrior("max_20x")).toBe(20);
    expect(planPrior("TEAM")).toBe(1.25);
    expect(planPrior("mystery")).toBeNull();
    expect(planPrior(null)).toBeNull();
  });

  it("given overrides on both accounts, when it computes the ratio, then the overrides decide, whatever the plans or profiles", () => {
    // When
    const result = capacityRatio(
      capacity("a", { weightOverride: 1, plan: "max", profile: profile(1) }),
      capacity("b", { weightOverride: 4, plan: "pro", profile: profile(1) }),
    );
    // Then: one point of the active account is a quarter of a point of the destination
    expect(result).toEqual({ ratio: 0.25, source: RatioSource.Override });
  });

  it("given learned profiles on both, when it computes the ratio, then it is the destination's p90 over the active's", () => {
    // When: the active burns 3 pp/min, the destination 0.6 pp/min for the same kind of work
    const result = capacityRatio(
      capacity("a", { profile: profile(3), plan: "pro" }),
      capacity("b", { profile: profile(0.6), plan: "pro" }),
    );
    // Then
    expect(result.source).toBe(RatioSource.Learned);
    expect(result.ratio).toBeCloseTo(0.2, 5);
  });

  it("given a learned ratio far out of range, when it computes it, then it is clamped", () => {
    const wild = capacityRatio(
      capacity("a", { profile: profile(100) }),
      capacity("b", { profile: profile(0.01) }),
    );
    expect(wild.ratio).toBeCloseTo(0.1, 5);
    const other = capacityRatio(
      capacity("a", { profile: profile(0.01) }),
      capacity("b", { profile: profile(100) }),
    );
    expect(other.ratio).toBe(10);
  });

  it("given a profile with too few observations on one side, when it computes the ratio, then the plan prior is used", () => {
    // When
    const result = capacityRatio(
      capacity("a", { profile: profile(3, 2), plan: "pro" }),
      capacity("b", { profile: profile(0.6), plan: "max" }),
    );
    // Then
    expect(result).toEqual({ ratio: 0.2, source: RatioSource.PlanPrior });
  });

  it("given a profile with a zero rate, when it computes the ratio, then it is not used", () => {
    const result = capacityRatio(
      capacity("a", { profile: profile(0) }),
      capacity("b", { profile: profile(1) }),
    );
    expect(result.source).toBe(RatioSource.Assumed);
  });

  it("given one account with a known plan and the other unknown, when it computes the ratio, then unknown counts as 1", () => {
    expect(capacityRatio(capacity("a", { plan: "pro" }), capacity("b", { plan: "max" }))).toEqual({
      ratio: 0.2,
      source: RatioSource.PlanPrior,
    });
    expect(capacityRatio(capacity("a"), capacity("b", { plan: "max" })).ratio).toBe(0.2);
  });

  it("given nothing known, when it computes the ratio, then they are assumed equal", () => {
    expect(capacityRatio(capacity("a"), capacity("b"))).toEqual({ ratio: 1, source: RatioSource.Assumed });
  });

  it("given an override on only one side, when it computes the ratio, then the override and the other's plan prior are used", () => {
    const result = capacityRatio(capacity("a", { weightOverride: 2 }), capacity("b", { plan: "max" }));
    expect(result).toEqual({ ratio: 0.4, source: RatioSource.PlanPrior });
  });
});

describe("activeLoadOf", () => {
  it("given a rise of 2 points per minute, when it reads the load, then it is the pessimistic rate", () => {
    // Given
    const history = rising(50, 2, 10);
    const current = history.at(-1) as UsageSample;
    // When
    const load = activeLoadOf(current, history, PARAMS, new Date(NOW));
    // Then
    expect(load?.source).toBe("measured");
    expect(load?.fiveHour).toBeCloseTo(2.5, 5);
  });

  it("given an idle account, when it reads the load, then the rate is zero and still measured", () => {
    // Given
    const history = rising(50, 0, 10);
    const current = history.at(-1) as UsageSample;
    // When
    const load = activeLoadOf(current, history, PARAMS, new Date(NOW));
    // Then: a profile no longer stands in here; loadForCandidate decides what to assume
    expect(load).toMatchObject({ fiveHour: 0, source: LoadSource.Measured });
  });

  it("given no history, when it reads the load, then it is unknown", () => {
    const current = sample("a", { five: 50, fiveReset: FIVE_RESET, week: 10, weekReset: at(24 * HOUR) });
    expect(activeLoadOf(current, [], PARAMS, new Date(NOW))).toBeNull();
  });
});

describe("loadForCandidate", () => {
  const ratio = { ratio: 0.2, source: RatioSource.PlanPrior };
  const base = (extra: Partial<Parameters<typeof loadForCandidate>[1]> = {}) => ({
    active: capacity("active"),
    candidate: capacity("candidate"),
    ratio,
    floorPerMinute: 1,
    sessionsOpen: true,
    ...extra,
  });

  it("given a measured rising load, when the fallback is consulted, then the measured load is kept", () => {
    // Given
    const measured: ActiveLoad = { fiveHour: 2, week: 0.1, source: LoadSource.Measured };
    // When
    const load = loadForCandidate(
      measured,
      base({ candidate: capacity("candidate", { profile: profile(9) }) }),
    );
    // Then
    expect(load).toBe(measured);
  });

  it("given an unknown load and a candidate with its own profile, when it resolves, then the candidate's p90 is used in its own points", () => {
    // Given: the candidate burned 8 points per minute in the past; the ratio of 0.2 must not shrink it
    const candidate = capacity("candidate", { profile: profile(8, MIN_CANDIDATE_PROFILE_OBSERVATIONS) });
    // When
    const load = loadForCandidate(
      null,
      base({ candidate, active: capacity("active", { profile: profile(1) }) }),
    );
    // Then: the load is expressed in the active's points so that load * ratio is the candidate's 8
    expect(load?.source).toBe(LoadSource.CandidateProfile);
    expect((load?.fiveHour ?? 0) * ratio.ratio).toBeCloseTo(8, 5);
  });

  it("given a candidate profile with only two observations, when it resolves, then it is not trusted and the active profile is next", () => {
    // Given
    const candidate = capacity("candidate", { profile: profile(8, MIN_CANDIDATE_PROFILE_OBSERVATIONS - 1) });
    const active = capacity("active", { profile: profile(3, MIN_ACTIVE_PROFILE_OBSERVATIONS) });
    // When
    const load = loadForCandidate(null, base({ candidate, active }));
    // Then: the active profile is in the active's own points, converted later by the ratio
    expect(load).toEqual({ fiveHour: 3, week: null, source: LoadSource.ActiveProfile });
  });

  it("given an active profile with one observation, when it resolves with sessions open, then the floor applies", () => {
    // Given
    const active = capacity("active", { profile: profile(3, MIN_ACTIVE_PROFILE_OBSERVATIONS - 1) });
    // When
    const load = loadForCandidate({ fiveHour: 0, week: 0.2, source: LoadSource.Measured }, base({ active }));
    // Then: 1 point per minute in the candidate's points, and the weekly rate stays
    expect(load?.source).toBe(LoadSource.DefaultFloor);
    expect((load?.fiveHour ?? 0) * ratio.ratio).toBeCloseTo(1, 5);
    expect(load?.week).toBe(0.2);
  });

  it("given nothing known and no open sessions, when it resolves, then no floor is invented", () => {
    // When
    const load = loadForCandidate(
      { fiveHour: 0, week: null, source: LoadSource.Measured },
      base({ sessionsOpen: false }),
    );
    // Then
    expect(load).toEqual({ fiveHour: 0, week: null, source: LoadSource.Measured });
    expect(loadForCandidate(null, base({ sessionsOpen: false }))).toBeNull();
  });

  it("given a floor of zero, when it resolves with sessions open, then the floor is off", () => {
    expect(loadForCandidate(null, base({ floorPerMinute: 0 }))).toBeNull();
  });
});

describe("estimateRunway", () => {
  const load: ActiveLoad = { fiveHour: 4, week: null, source: LoadSource.Measured };
  const ratio = { ratio: 1, source: RatioSource.Assumed };

  it("given 60% used and a load of 4 points per minute, when it estimates, then it lasts 10 min on the 5 h window", () => {
    // Given
    const candidate = sample("b", { five: 60, fiveReset: FIVE_RESET, week: 10, weekReset: at(48 * HOUR) });
    // When
    const runway = estimateRunway(candidate, new Date(NOW), load, ratio);
    // Then
    expect(runway.minutes).toBeCloseTo(10, 5);
    expect(runway.window).toBe(ProjectedWindow.FiveHour);
    expect(runway.loadPerMinute).toBe(4);
  });

  it("given a window five times larger, when it estimates, then the load shrinks and the runway grows by that factor", () => {
    // Given
    const candidate = sample("b", { five: 60, fiveReset: FIVE_RESET });
    // When
    const runway = estimateRunway(candidate, new Date(NOW), load, {
      ratio: 0.2,
      source: RatioSource.PlanPrior,
    });
    // Then
    expect(runway.minutes).toBeCloseTo(50, 5);
    expect(runway.loadPerMinute).toBeCloseTo(0.8, 5);
    expect(runway.source).toBe(RatioSource.PlanPrior);
  });

  it("given a window that resets before it would fill, when it estimates, then that window does not bind", () => {
    // Given: 60% used, 10 min to fill, but the window resets in 5 min
    const candidate = sample("b", { five: 60, fiveReset: at(5 * MIN) });
    // Then
    expect(estimateRunway(candidate, new Date(NOW), load, ratio).minutes).toBeNull();
  });

  it("given a weekly load, when the week is tighter, then the week binds", () => {
    // Given
    const candidate = sample("b", { five: 10, fiveReset: FIVE_RESET, week: 90, weekReset: at(48 * HOUR) });
    // When
    const runway = estimateRunway(
      candidate,
      new Date(NOW),
      { fiveHour: 1, week: 0.5, source: LoadSource.Measured },
      ratio,
    );
    // Then: 10/0.5 = 20 min on the week against 90 min on the 5 h window
    expect(runway.minutes).toBeCloseTo(20, 5);
    expect(runway.window).toBe(ProjectedWindow.Week);
  });

  it("given no load on any window, when it estimates, then it does not run out", () => {
    const candidate = sample("b", { five: 60, fiveReset: FIVE_RESET });
    const runway = estimateRunway(
      candidate,
      new Date(NOW),
      { fiveHour: 0, week: null, source: LoadSource.Measured },
      ratio,
    );
    expect(runway).toMatchObject({ minutes: null, window: null, loadPerMinute: 0 });
  });

  it("given a window already full, when it estimates, then the runway is zero", () => {
    const candidate = sample("b", { five: 100, fiveReset: FIVE_RESET });
    expect(estimateRunway(candidate, new Date(NOW), load, ratio).minutes).toBe(0);
  });

  it("given a window with an unknown reset and one that was not measured, when it estimates, then the known one decides", () => {
    const candidate = sample("b", { five: 60, week: null });
    expect(
      estimateRunway(candidate, new Date(NOW), { fiveHour: 4, week: 1, source: LoadSource.Measured }, ratio)
        .minutes,
    ).toBeCloseTo(10, 5);
  });
});

describe("ordering by runway", () => {
  const entry = (id: string, minutes: number | null | undefined) => ({
    id,
    runway:
      minutes === undefined
        ? null
        : {
            minutes,
            window: null,
            loadPerMinute: 1,
            ratio: 1,
            source: RatioSource.Assumed,
            loadSource: LoadSource.Measured,
          },
  });

  it("given a runway above the minimum, unbounded or unknown, when checked, then it lasts long enough", () => {
    expect(lastsLongEnough(entry("a", 15).runway, 15)).toBe(true);
    expect(lastsLongEnough(entry("a", null).runway, 15)).toBe(true);
    expect(lastsLongEnough(entry("a", undefined).runway, 15)).toBe(true);
    expect(lastsLongEnough(undefined, 15)).toBe(true);
    expect(lastsLongEnough(entry("a", 14.9).runway, 15)).toBe(false);
  });

  it("given the first in order lasts 5 min and the second 40 min, when ordered, then the second goes first and the first is reported as skipped", () => {
    // When
    const order = orderByRunway([entry("short", 5), entry("long", 40), entry("longest", 90)], 15);
    // Then: those that last keep their order; the short one comes after
    expect(order.ordered.map((item) => item.id)).toEqual(["long", "longest", "short"]);
    expect(order.skipped.map((item) => item.id)).toEqual(["short"]);
    expect(order.noneLasts).toBe(false);
  });

  it("given all last long enough, when ordered, then the order is untouched", () => {
    const order = orderByRunway([entry("x", 20), entry("y", 200), entry("z", null)], 15);
    expect(order.ordered.map((item) => item.id)).toEqual(["x", "y", "z"]);
    expect(order.skipped).toEqual([]);
  });

  it("given none lasts, when ordered, then the longest runway is first and it says that none lasts", () => {
    const order = orderByRunway([entry("a", 3), entry("b", 9), entry("c", 9), entry("d", 1)], 15);
    expect(order.ordered.map((item) => item.id)).toEqual(["b", "c", "a", "d"]);
    expect(order.noneLasts).toBe(true);
  });

  it("given no candidates, when ordered, then nothing lasts but there is nothing to warn about", () => {
    expect(orderByRunway([], 15)).toEqual({ ordered: [], skipped: [], noneLasts: false });
  });
});

describe("runway wording", () => {
  it("given minutes, when described, then it is rounded to a readable unit", () => {
    expect(describeRunwayMinutes(0.4)).toBe("less than 1 min");
    expect(describeRunwayMinutes(11.6)).toBe("about 12 min");
    expect(describeRunwayMinutes(180)).toBe("about 3 h");
    expect(describeRunwayMinutes(5000)).toBe("more than a day");
  });

  it("given a runway, when described, then the sentence names the current load", () => {
    const runway = {
      minutes: 7,
      window: null,
      loadPerMinute: 1,
      ratio: 1,
      source: RatioSource.Assumed,
      loadSource: LoadSource.Measured,
    };
    expect(describeRunway(runway)).toBe("it should last about 7 min under the current load");
    expect(describeRunway(runway, "will")).toBe("it will last about 7 min under the current load");
    expect(describeRunway({ ...runway, minutes: null })).toBe(
      "it is not expected to run out under the current load",
    );
    expect(describeRunway(null)).toBeNull();
    expect(describeRunway(undefined)).toBeNull();
  });
});
