import { describe, expect, it } from "vitest";
import { decideUnattended } from "../src/auto/unattended-decision.js";
import { AlgorithmKind, type AlgorithmSpec, buildAlgorithm, STANDARD } from "../tools/sim/algorithms.js";
import { runSimulation, type SimulationMetrics } from "../tools/sim/engine.js";
import {
  buildDemand,
  buildLoginExpiries,
  createRandom,
  fleetOf,
  fleetWeeklyCapacity,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  NO_FAULTS,
  Profile,
  type ScenarioSpec,
} from "../tools/sim/model.js";

function scenario(extra: Partial<ScenarioSpec> = {}): ScenarioSpec {
  return {
    name: "unit",
    seed: 7,
    days: 4,
    accounts: fleetOf(3),
    profile: Profile.Office,
    utilization: 0.6,
    weekFactors: [],
    faults: NO_FAULTS,
    swapOverheadUnits: 3,
    ...extra,
  };
}

const BALANCE: AlgorithmSpec = { name: "balance", kind: AlgorithmKind.Balance, config: {} };
const withoutWall = ({ wallMs: _wall, ...rest }: SimulationMetrics) => rest;

describe("the random numbers", () => {
  it("given the same seed, when numbers are drawn, then the sequence repeats; another seed gives another", () => {
    // When
    const draw = (seed: number) => Array.from({ length: 5 }, createRandom(seed));

    // Then
    expect(draw(3)).toEqual(draw(3));
    expect(draw(3)).not.toEqual(draw(4));
  });
});

describe("the demand", () => {
  it("given a utilization of 0.6, when the demand is built, then the days add up to that share of the fleet's capacity", () => {
    // Given
    const spec = scenario({ days: 14 });

    // When
    const total = buildDemand(spec).reduce((sum, value) => sum + value, 0);

    // Then
    expect(total).toBeCloseTo(0.6 * fleetWeeklyCapacity(spec.accounts) * 2, 3);
  });

  it("given the office profile, when the weekend and a Wednesday at 10:00 are read, then only the weekday has load", () => {
    // Given
    const demand = buildDemand(scenario({ days: 7 }));
    const at = (day: number, hour: number) => demand[day * MINUTES_PER_DAY + hour * 60 + 5] ?? 0;

    // Then
    expect(at(2, 10)).toBeGreaterThan(0);
    expect(at(2, 3)).toBe(0);
    expect(at(5, 10)).toBe(0);
    expect(at(6, 15)).toBe(0);
  });

  it("given weekly factors of 1.4 and 0.6, when two weeks are built, then the first carries clearly more than the second", () => {
    // Given
    const demand = buildDemand(scenario({ days: 14, weekFactors: [1.4, 0.6] }));
    const week = (index: number) =>
      demand
        .slice(index * MINUTES_PER_WEEK, (index + 1) * MINUTES_PER_WEEK)
        .reduce((sum, value) => sum + value, 0);

    // Then
    expect(week(0) / week(1)).toBeGreaterThan(1.8);
  });

  it("given a seed, when the demand is built twice, then it is identical; with another seed it is not", () => {
    // Then
    expect(buildDemand(scenario())).toEqual(buildDemand(scenario()));
    expect(buildDemand(scenario({ seed: 8 }))).not.toEqual(buildDemand(scenario()));
  });

  it("given a login expiry chance, when the ranges are built, then they are seeded and last as long as asked", () => {
    // Given
    const faults = { ...NO_FAULTS, loginExpiryPerDay: 1, loginExpiredMinutes: 120 };
    const spec = scenario({ days: 10, faults });

    // When
    const ranges = buildLoginExpiries(spec);

    // Then
    expect(ranges).toEqual(buildLoginExpiries(spec));
    const first = ranges.get("acct-a") ?? [];
    expect(first.length).toBeGreaterThan(0);
    for (const [from, to] of first) expect(to - from).toBe(120);
  });
});

describe("a simulation", () => {
  it("given the same scenario and algorithm, when it runs twice, then the metrics are identical", () => {
    // When
    const first = runSimulation(scenario(), buildAlgorithm(STANDARD));
    const second = runSimulation(scenario(), buildAlgorithm(STANDARD));

    // Then
    expect(withoutWall(second)).toEqual(withoutWall(first));
  });

  it("given the standard algorithm, when it is built, then it is the real decision of cca, not a copy", () => {
    // When / Then
    expect(buildAlgorithm(STANDARD).decide).toBe(decideUnattended);
  });

  it("given any run, when it ends, then served plus unserved is the demand and the numbers are in range", () => {
    // When
    const metrics = runSimulation(scenario({ utilization: 1.1, days: 5 }), buildAlgorithm(STANDARD));

    // Then
    expect(metrics.servedUnits + metrics.unservedUnits).toBeCloseTo(metrics.demandUnits, 4);
    expect(metrics.unservedShare).toBeGreaterThanOrEqual(0);
    expect(metrics.unservedShare).toBeLessThanOrEqual(1);
    expect(metrics.anyFullMinutes).toBeGreaterThanOrEqual(metrics.fiveHourFullMinutes);
    expect(metrics.anyFullMinutes).toBeGreaterThanOrEqual(metrics.weekFullMinutes);
    expect(metrics.minSlotHeadroom).toBeGreaterThanOrEqual(0);
    expect(metrics.p05SlotHeadroom).toBeLessThanOrEqual(metrics.meanSlotHeadroom);
  });

  it("given no demand at all, when it runs, then nothing is served, no one swaps and no account fills", () => {
    // When
    // The week-expiry key is off here: with it on, the standard decision harvests an empty account whose week resets soon.
    const quiet = { ...STANDARD, weekExpiry: { enabled: false } };
    const metrics = runSimulation(scenario({ utilization: 0 }), buildAlgorithm(quiet));

    // Then
    expect(metrics.demandUnits).toBe(0);
    expect(metrics.swaps).toBe(0);
    expect(metrics.blockEvents).toBe(0);
    expect(metrics.stalledMinutes).toBe(0);
  });

  it("given a heavier load, when the same algorithm runs, then more of the fleet's capacity is used and more stalls come", () => {
    // When
    const light = runSimulation(scenario({ utilization: 0.3, days: 7 }), buildAlgorithm(STANDARD));
    const heavy = runSimulation(scenario({ utilization: 1.3, days: 7 }), buildAlgorithm(STANDARD));

    // Then
    expect(heavy.utilization).toBeGreaterThan(light.utilization);
    expect(heavy.unservedShare).toBeGreaterThan(light.unservedShare);
  });

  it("given the balance decision on a steady load, when it runs, then it swaps and spreads the consumption more evenly than the standard one", () => {
    // Given
    const steady = scenario({ profile: Profile.Steady, utilization: 0.5, days: 6 });

    // When
    const standard = runSimulation(steady, buildAlgorithm(STANDARD));
    const balanced = runSimulation(steady, buildAlgorithm(BALANCE));

    // Then
    expect(balanced.swaps).toBeGreaterThan(standard.swaps);
    expect(balanced.worstSpread).toBeLessThan(standard.worstSpread);
  });

  it("given noisy measurements and expiring logins, when it runs, then it still finishes and is repeatable", () => {
    // Given
    const faults = {
      measureDelayMinutes: 3,
      measureFailChance: 0.2,
      loginExpiryPerDay: 1,
      loginExpiredMinutes: 90,
    };
    const noisy = scenario({ faults, days: 4 });

    // When
    const first = runSimulation(noisy, buildAlgorithm(BALANCE));
    const second = runSimulation(noisy, buildAlgorithm(BALANCE));

    // Then
    expect(withoutWall(first)).toEqual(withoutWall(second));
    expect(first.decisions).toBeGreaterThan(0);
  });

  it("given a trace window, when it runs, then the points fall on the requested grid", () => {
    // When
    const metrics = runSimulation(scenario(), buildAlgorithm(STANDARD), {
      trace: { fromMinute: 600, toMinute: 1200, everyMinutes: 30 },
    });

    // Then
    expect(metrics.trace?.map((point) => point.minute)).toEqual(
      Array.from({ length: 21 }, (_, index) => 600 + index * 30),
    );
    expect(Object.keys(metrics.trace?.[0]?.five ?? {})).toEqual(["acct-a", "acct-b", "acct-c"]);
  });
});
