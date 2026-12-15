import { describe, expect, it } from "vitest";
import { autoConfigSchema, defaultAutoConfig } from "../src/auto/auto-config.js";
import {
  type CheckIntervalInput,
  CheckReason,
  checkIntervalAfter,
  nextCheckInterval,
} from "../src/auto/check-interval.js";
import { CHECKS_BEFORE_EXIT, CLOSE_DISTANCE_PERCENT, MIDDLE_BAND_SECONDS } from "../src/auto/check-pace.js";
import { ProjectedWindow, projectUsage, ratesOf } from "../src/auto/projection.js";
import { runScenario, SCENARIO_NAMES, ScenarioName } from "../src/auto/scenarios.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, decide, FAR, HOUR, MIN, NOW, NOW_MS, sample } from "./auto-decision-support.js";

const NOW_DATE = new Date(NOW);
const PARAMS = defaultAutoConfig();

function point(minutesAgo: number, percent: number) {
  return { at: NOW_MS - minutesAgo * MIN, percent };
}

describe("usage rates", () => {
  it("given points rising evenly, when it computes the rates, then short, long and peak agree and the pessimistic one carries the safety factor", () => {
    // Given: 2 points per minute for 6 min
    const points = [6, 5, 4, 3, 2, 1, 0].map((minutesAgo) => point(minutesAgo, 50 + (6 - minutesAgo) * 2));
    // When
    const rates = ratesOf(points, NOW_DATE, PARAMS);
    // Then
    expect(rates.short).toBeCloseTo(2, 5);
    expect(rates.long).toBeCloseTo(2, 5);
    expect(rates.peak).toBeCloseTo(2, 5);
    expect(rates.pessimistic).toBeCloseTo(2.5, 5);
  });

  it("given a burst 20 min ago and a calm last 5 min, when it computes the rates, then the pessimistic rate is the burst (the largest)", () => {
    // Given
    const points = [point(25, 40), point(20, 60), point(10, 61), point(0, 62)];
    // When
    const rates = ratesOf(points, NOW_DATE, PARAMS);
    // Then: peak 4/min, long 22/25 = 0.88, short has one point only
    expect(rates.short).toBeNull();
    expect(rates.long).toBeCloseTo(0.88, 5);
    expect(rates.peak).toBeCloseTo(4, 5);
    expect(rates.pessimistic).toBeCloseTo(5, 5);
  });

  it("given a single point, when it computes the rates, then there is no rate", () => {
    expect(ratesOf([point(0, 50)], NOW_DATE, PARAMS)).toEqual({
      short: null,
      long: null,
      peak: null,
      pessimistic: null,
    });
  });

  it("given usage that dropped between points, when it computes the rates, then the floor is zero", () => {
    // When
    const rates = ratesOf([point(5, 50), point(0, 40)], NOW_DATE, PARAMS);
    // Then
    expect(rates.pessimistic).toBe(0);
  });
});

describe("usage rates: minimum span", () => {
  it("given two points 30 s apart that differ by one tick, when it computes the rates, then there is no rate (no span to trust)", () => {
    // Given: 43% then 44% half a minute later would read as 2 pp/min short and long, and the same as a peak
    const points = [{ at: NOW_MS - 30_000, percent: 43 }, point(0, 44)];
    // When
    const rates = ratesOf(points, NOW_DATE, PARAMS);
    // Then
    expect(rates).toEqual({ short: null, long: null, peak: null, pessimistic: null });
  });

  it("given a one-tick rise 30 s apart after a calm hour, when it projects, then it does not project an exit", () => {
    // Given
    const reset = at(2 * HOUR);
    const history = [
      sample("a", { five: 60, fiveReset: reset, measuredAt: at(-40 * MIN) }),
      sample("a", { five: 60, fiveReset: reset, measuredAt: at(-30_000) }),
    ];
    const current = sample("a", { five: 61, fiveReset: reset });
    // When
    const projection = projectUsage(current, history, PARAMS, NOW_DATE);
    // Then: the only pair 2 min or more apart is flat (the 40 min ago point against the 30 s one is a flat span)
    expect(projection?.exceeds ?? false).toBe(false);
    expect(projection?.percent ?? 61).toBeLessThan(65);
  });

  it("given a sustained rise measured every minute, when it computes the rates, then the burst is still seen", () => {
    // Given: 4 points per minute for 4 minutes
    const points = [4, 3, 2, 1, 0].map((minutesAgo) => point(minutesAgo, 50 + (4 - minutesAgo) * 4));
    // When
    const rates = ratesOf(points, NOW_DATE, PARAMS);
    // Then
    expect(rates.peak).toBeCloseTo(4, 5);
    expect(rates.short).toBeCloseTo(4, 5);
    expect(rates.pessimistic).toBeCloseTo(5, 5);
  });

  it("given a sustained rise, when it projects, then the exit is triggered", () => {
    // Given: 80% rising 3 pp/min for 6 min, measured every minute
    const reset = at(2 * HOUR);
    const history = [6, 5, 4, 3, 2, 1].map((minutesAgo) =>
      sample("a", { five: 80 - (3 * minutesAgo) / 1, fiveReset: reset, measuredAt: at(-minutesAgo * MIN) }),
    );
    const current = sample("a", { five: 80, fiveReset: reset });
    // When
    const projection = projectUsage(current, history, PARAMS, NOW_DATE);
    // Then
    expect(projection?.exceeds).toBe(true);
  });

  it("given a minimum span of zero, when two points are 30 s apart, then the rate is measured as before", () => {
    // When
    const rates = ratesOf([{ at: NOW_MS - 30_000, percent: 43 }, point(0, 44)], NOW_DATE, {
      ...PARAMS,
      projectionMinSpanMinutes: 0,
    });
    // Then
    expect(rates.peak).toBeCloseTo(2, 5);
  });

  it("given a negative minimum span, when the configuration is parsed, then it is rejected", () => {
    expect(autoConfigSchema.safeParse({ ...defaultAutoConfig(), projectionMinSpanMinutes: -1 }).success).toBe(
      false,
    );
  });
});

describe("usage projection", () => {
  const history = [
    sample("a", { five: 60, fiveReset: at(2 * HOUR), week: 20, weekReset: FAR, measuredAt: at(-5 * MIN) }),
  ];
  const current = sample("a", { five: 70, fiveReset: at(2 * HOUR), week: 20, weekReset: FAR });

  it("given 60% five min ago and 70% now, when it projects, then it reports the rates, the 10 min projection and the minutes to 100%", () => {
    // When
    const projection = projectUsage(current, history, PARAMS, NOW_DATE);
    // Then: 2 points/min, times 1.25 = 2.5/min
    const five = projection?.windows.find((window) => window.window === ProjectedWindow.FiveHour);
    expect(five).toMatchObject({ percent: 70, minutes: 10, endsAtReset: false, exceeds: false });
    expect(five?.projected).toBeCloseTo(95, 5);
    expect(five?.minutesToLimit).toBeCloseTo(12, 5);
    expect(projection?.exceeds).toBe(false);
  });

  it("given a safety margin of 5%, when the projection reaches 95%, then it exceeds (100 minus the margin)", () => {
    // When
    const projection = projectUsage(current, history, { ...PARAMS, safetyMarginPercent: 5 }, NOW_DATE);
    // Then
    expect(projection?.exceeds).toBe(true);
  });

  it("given no earlier measurement, when it projects, then there is no projection", () => {
    expect(projectUsage(current, [], PARAMS, NOW_DATE)).toBeNull();
  });

  it("given a window already reset in the sample, when it projects, then that window counts as zero", () => {
    // Given
    const reset = sample("a", {
      five: 99,
      fiveReset: at(-MIN),
      week: 20,
      weekReset: FAR,
      measuredAt: at(-5 * MIN),
    });
    // When
    const projection = projectUsage(reset, [], PARAMS, NOW_DATE);
    // Then
    expect(projection).toBeNull();
  });
});

describe("adaptive check interval", () => {
  const params = { checkMinSeconds: 30, checkMaxSeconds: 300 };
  const base: CheckIntervalInput = {
    worstPercent: 20,
    exitPercent: 90,
    ratePerMinute: null,
    blocked: false,
    waiting: false,
  };

  it("given an idle account far from its exit, when it computes the interval, then it is the maximum", () => {
    expect(nextCheckInterval(base, params)).toEqual({ seconds: 300, reason: CheckReason.Idle });
  });

  it("given an account at or past its exit or ceiling, when it computes the interval, then it is the minimum (regime at the ceiling)", () => {
    expect(nextCheckInterval({ ...base, worstPercent: 97, exitPercent: 97 }, params)).toEqual({
      seconds: 30,
      reason: CheckReason.Urgent,
    });
    expect(nextCheckInterval({ ...base, worstPercent: 99.6, exitPercent: 97 }, params).seconds).toBe(30);
  });

  it("given a blocked account, when it computes the interval, then it is the minimum", () => {
    expect(nextCheckInterval({ ...base, worstPercent: 100, blocked: true }, params).seconds).toBe(30);
  });

  it("given a decision to wait, when it computes the interval, then it is the maximum (measuring faster changes nothing)", () => {
    expect(nextCheckInterval({ ...base, worstPercent: 100, blocked: true, waiting: true }, params)).toEqual({
      seconds: 300,
      reason: CheckReason.Waiting,
    });
  });

  it("given an account that could not be evaluated, when it computes the interval, then it looks again after twice the minimum", () => {
    expect(nextCheckInterval({ ...base, worstPercent: null }, params)).toEqual({
      seconds: 60,
      reason: CheckReason.Unknown,
    });
  });

  it("given a distance inside the middle band, when the account is not rising, then the interval is two minutes", () => {
    // Given: 10 points from the exit, where the middle band ends
    const input = { ...base, worstPercent: 80, exitPercent: 90 };
    // Then
    expect(CLOSE_DISTANCE_PERCENT).toBe(10);
    expect(nextCheckInterval(input, params)).toEqual({
      seconds: MIDDLE_BAND_SECONDS,
      reason: CheckReason.Pressure,
    });
  });

  it("given a distance shorter than the close band, when the account is not rising, then the interval shrinks linearly to the minimum", () => {
    // Given: 5 points from the exit, half of the 10 point band: halfway between 30 and 60
    const input = { ...base, worstPercent: 85, exitPercent: 90 };
    // Then
    expect(nextCheckInterval(input, params)).toEqual({ seconds: 45, reason: CheckReason.Pressure });
  });

  it("given a fast rise far from the exit, when it computes the interval, then it leaves six measurements before the exit", () => {
    // Given: 40 points to go at 5 points/min = 8 min = 480 s; a sixth of it is 80 s
    const input = { ...base, worstPercent: 50, exitPercent: 90, ratePerMinute: 5 };
    // Then
    expect(CHECKS_BEFORE_EXIT).toBe(6);
    expect(nextCheckInterval(input, params)).toEqual({ seconds: 80, reason: CheckReason.Pressure });
  });

  it("given an extreme rate, when it computes the interval, then the minimum bounds it; with custom bounds, they apply", () => {
    // Then
    expect(nextCheckInterval({ ...base, worstPercent: 85, ratePerMinute: 40 }, params).seconds).toBe(30);
    expect(
      nextCheckInterval({ ...base, worstPercent: 10 }, { checkMinSeconds: 45, checkMaxSeconds: 600 }).seconds,
    ).toBe(600);
  });

  it("given decisions, when it derives the interval from them, then 99.6% is urgent, a blocked wait is idle and a calm account is idle", () => {
    // Given
    const urgent = decide({ active: { five: 99.6, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR } });
    const calm = decide({ active: { five: 20, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR } });
    const waiting = decide({
      active: { five: 100, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR, blocked: true },
      other: { five: 100, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
    });
    // Then
    expect(checkIntervalAfter(urgent, PARAMS).seconds).toBe(PARAMS.checkMinSeconds);
    expect(checkIntervalAfter(calm, PARAMS)).toEqual({ seconds: 300, reason: CheckReason.Idle });
    expect(waiting.action).toBe(UnattendedAction.Wait);
    expect(checkIntervalAfter(waiting, PARAMS).reason).toBe(CheckReason.Waiting);
  });
});

describe("auto.json parameters", () => {
  it("given an old auto.json without the new fields, when it is parsed, then the defaults fill them", () => {
    // When
    const config = autoConfigSchema.parse({
      version: 1,
      enabled: true,
      unattended: true,
      authorizedBy: null,
      authorizedAt: null,
    });
    // Then
    expect(config).toMatchObject({
      ceilingPercent: 97,
      safetyMarginPercent: 3,
      projectionShortMinutes: 5,
      projectionSafetyFactor: 1.25,
      thresholdPercent: 85,
      checkMinSeconds: 10,
      checkMaxSeconds: 300,
      minMeasureSeconds: 5,
      measureLatencySeconds: 30,
    });
  });

  it("given a minimum check interval above the maximum, when it is parsed, then it is rejected", () => {
    // When
    const parsed = autoConfigSchema.safeParse({ ...defaultAutoConfig(), checkMinSeconds: 400 });
    // Then
    expect(parsed.success).toBe(false);
  });

  it("given a safety factor below 1 or a ceiling above 100, when it is parsed, then it is rejected", () => {
    expect(autoConfigSchema.safeParse({ ...defaultAutoConfig(), projectionSafetyFactor: 0.5 }).success).toBe(
      false,
    );
    expect(autoConfigSchema.safeParse({ ...defaultAutoConfig(), ceilingPercent: 101 }).success).toBe(false);
  });
});

describe("synthetic scenarios (cca auto simulate --scenario)", () => {
  const config = defaultAutoConfig();

  it("given the parallel-agents scenario, when it runs, then it swaps to work-b by projection, 8 min before the limit, from 70%", () => {
    // When
    const run = runScenario(ScenarioName.ParallelAgents, config, NOW_DATE);
    // Then
    expect(run.points).toHaveLength(11);
    expect(run.points.at(-1)?.fiveHourPercent).toBe(70);
    expect(run.decision.action).toBe(UnattendedAction.Swap);
    expect(run.decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(run.decision.to).toBe("work-b");
    expect(run.decision.plan?.projectedPercent).toBeCloseTo(107.5, 5);
    expect(run.decision.plan?.minutesToLimit).toBeCloseTo(8, 5);
    expect(run.projection?.windows[0]?.rates.pessimistic).toBeCloseTo(3.75, 5);
  });

  it("given the parallel-agents scenario with a safety factor of 1, when it runs, then the lead time is 10 min (30 points at 3 per minute)", () => {
    // When
    const run = runScenario(ScenarioName.ParallelAgents, { ...config, projectionSafetyFactor: 1 }, NOW_DATE);
    // Then
    expect(run.decision.plan?.minutesToLimit).toBeCloseTo(10, 5);
  });

  it("given the near-ceiling scenario, when it runs, then 99.6% swaps to the best alternative although the last swap was 2 min ago", () => {
    // When
    const run = runScenario(ScenarioName.NearCeiling, config, NOW_DATE);
    // Then
    expect(run.points.map((entry) => entry.fiveHourPercent)).toEqual([99.6]);
    expect(run.lastSwapAt).toBe(new Date(NOW_MS - 2 * MIN).toISOString());
    expect(run.decision.action).toBe(UnattendedAction.Swap);
    expect(run.decision.to).toBe("work-b");
    expect(run.decision.message).toContain("99.6%");
  });

  it("given the blocked scenario, when it runs, then it swaps at once to work-b with the reason exit-blocked", () => {
    // When
    const run = runScenario(ScenarioName.Blocked, config, NOW_DATE);
    // Then
    expect(run.decision.action).toBe(UnattendedAction.Swap);
    expect(run.decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(run.decision.to).toBe("work-b");
    expect(run.projection).toBeNull();
  });

  it("lists the scenarios", () => {
    expect([...SCENARIO_NAMES].sort()).toEqual([
      "blocked",
      "burn-expiring",
      "candidate-ignored-before-block",
      "incident-90-to-100",
      "incident-all-blocked-then-restore",
      "near-ceiling",
      "parallel-agents",
      "priority-expired",
      "priority-hold",
      "priority-relay",
      "priority-return",
      "priority-week-exhausted",
      "pro-burst-after-swap",
      "pro-exhausting",
      "rising-43",
    ]);
  });
});
