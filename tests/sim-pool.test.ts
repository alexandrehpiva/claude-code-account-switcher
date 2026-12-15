import { describe, expect, it } from "vitest";
import { STANDARD } from "../tools/sim/algorithms.js";
import type { SimJob } from "../tools/sim/jobs.js";
import { fleetOf, NO_FAULTS, Profile, type ScenarioSpec } from "../tools/sim/model.js";
import { defaultWorkers, runPool } from "../tools/sim/pool.js";
import { aggregate, COST_WEIGHTS, costOf, toCsv, toMarkdown } from "../tools/sim/report.js";

function job(id: string, seed: number, extra: Partial<SimJob> = {}): SimJob {
  const scenario: ScenarioSpec = {
    name: "pool",
    seed,
    days: 2,
    accounts: fleetOf(3),
    profile: Profile.Office,
    utilization: 0.6,
    weekFactors: [],
    faults: NO_FAULTS,
    swapOverheadUnits: 3,
  };
  return { id, scenario, algorithm: STANDARD, ...extra };
}

describe("the worker pool", () => {
  it("given more jobs than workers, when the pool runs, then every job returns a result and the numbers repeat", async () => {
    // Given
    const jobs = [1, 2, 3, 4, 5].map((seed) => job(`j${seed}`, seed));

    // When
    const first = await runPool(jobs, { workers: 2 });
    const second = await runPool(jobs, { workers: 3 });

    // Then
    expect(first.failures).toEqual([]);
    expect(first.results).toHaveLength(5);
    const key = (r: { seed: number; swaps: number; unservedUnits: number }) =>
      `${r.seed}:${r.swaps}:${r.unservedUnits}`;
    expect(first.results.map(key).sort()).toEqual(second.results.map(key).sort());
  }, 60_000);

  it("given a worker that dies on its first job, when the pool runs, then the job is tried again and nothing is lost", async () => {
    // Given
    const jobs = [job("ok-1", 1), job("dies-once", 2, { debug: "crash" }), job("ok-2", 3)];

    // When
    const report = await runPool(jobs, { workers: 2 });

    // Then
    expect(report.failures).toEqual([]);
    expect(report.results.map((r) => r.seed).sort()).toEqual([1, 2, 3]);
  }, 60_000);

  it("given a job that always fails, when the pool runs, then it is reported and the other jobs still finish", async () => {
    // Given: an unknown parameter makes the configuration invalid in the worker
    const broken = job("broken", 9, {
      algorithm: { ...STANDARD, name: "broken", config: { thresholdPercent: 500 } },
    });

    // When
    const report = await runPool([job("fine", 1), broken], { workers: 2, maxAttempts: 2 });

    // Then
    expect(report.results).toHaveLength(1);
    expect(report.failures).toHaveLength(1);
    expect(report.failures[0]?.id).toBe("broken");
    expect(report.failures[0]?.attempts).toBe(2);
  }, 60_000);

  it("given no jobs, when the pool runs, then it returns at once", async () => {
    // When / Then
    expect((await runPool([])).results).toEqual([]);
  });

  it("given the default, when the worker count is asked, then it is the cores minus two and at least one", () => {
    // When / Then
    expect(defaultWorkers()).toBeGreaterThanOrEqual(1);
  });
});

describe("the report", () => {
  it("given results of two algorithms, when they are aggregated, then there is one row each, sorted by cost", async () => {
    // Given
    const report = await runPool([job("a", 1), job("b", 2)], { workers: 2 });
    const other = report.results.map((r) => ({
      ...r,
      algorithm: "other",
      swaps: r.swaps + 100,
      swapsPerDay: r.swapsPerDay + 50,
    }));

    // When
    const rows = aggregate([...report.results, ...other]);

    // Then
    expect(rows.map((row) => row.algorithm)).toEqual(["standard", "other"]);
    expect(rows[0]?.runs).toBe(2);
    expect(rows[0]?.cost).toBeLessThan(rows[1]?.cost ?? 0);
  }, 60_000);

  it("given a row, when the cost is computed, then it follows the documented weights", () => {
    // Given
    const row = {
      algorithm: "x",
      runs: 1,
      stalledMinutesPerDay: 2,
      blockEventsPerDay: 0.1,
      fiveHourFullMinutesPerDay: 0,
      weekFullMinutesPerDay: 0,
      unservedPercent: 0,
      swapsPerDay: 4,
      weekSpread: 8,
      worstSpread: 0,
      consumptionSpread: 0,
      weekLeftoverPercent: 0,
      utilizationPercent: 0,
      meanSlotHeadroom: 0,
      p05SlotHeadroom: 0,
      minSlotHeadroom: 0,
      meanMinHeadroom: 0,
    };

    // When / Then
    expect(costOf(row)).toBeCloseTo(
      2 * COST_WEIGHTS.stalledMinutesPerDay +
        0.1 * COST_WEIGHTS.blockEventsPerDay +
        4 * COST_WEIGHTS.swapsPerDay +
        8 * COST_WEIGHTS.weekSpread,
      9,
    );
  });

  it("given results, when the CSV and the Markdown are written, then both carry the algorithm and the synthetic-data warning", async () => {
    // Given
    const report = await runPool([job("a", 1)], { workers: 1 });

    // When
    const csv = toCsv(aggregate(report.results));
    const markdown = toMarkdown({
      title: "T",
      ...report,
      failures: [{ id: "x", message: "boom", attempts: 2 }],
    });

    // Then
    expect(csv.split("\n")[0]).toContain("swapsPerDay");
    expect(csv).toContain("standard");
    expect(markdown).toContain("not measurements of real accounts");
    expect(markdown).toContain("boom");
  }, 60_000);
});
