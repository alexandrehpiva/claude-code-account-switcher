import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario, ScenarioName } from "../src/auto/scenarios.js";
import { formatScenario, formatSimulation, simulateScenario } from "../src/auto/simulate.js";
import { runTimeline, type TimelineSpec } from "../src/auto/timeline.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import { resolvePaths } from "../src/core/paths.js";
import { MIN, NOW, NOW_MS, sample } from "./auto-decision-support.js";
import { FakeClock } from "./registry-support.js";

const NOW_DATE = new Date(NOW);
const config = defaultAutoConfig();
const temporaryDirs: string[] = [];

afterEach(async () => {
  for (const dir of temporaryDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cca-timeline-"));
  temporaryDirs.push(dir);
  return dir;
}

describe("incident-90-to-100", () => {
  it("given the default outcomes (the swap is refused for five minutes), when it runs, then it decides to swap at 90% and is blocked at 100% five minutes later", () => {
    // When
    const run = runScenario(ScenarioName.Incident90To100, config, NOW_DATE);
    // Then
    const steps = run.timeline?.steps ?? [];
    expect(steps.map((step) => Math.round(step.percents["work-a"] ?? 0))).toEqual([
      90, 92, 94, 96, 98, 100, 100,
    ]);
    expect(steps[0]?.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitThreshold,
    });
    expect(steps[0]?.committed).toBe(false);
    expect(steps[5]?.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitBlocked,
    });
    expect(steps[5]?.committed).toBe(true);
    expect(steps[6]?.activeId).toBe("personal");
    expect(run.decision).toBe(steps[0]?.decision);
  });

  it("given an injected outcome where the swap commits at once, when it runs, then the account leaves at 90% and nothing blocks", () => {
    // When
    const run = runScenario(ScenarioName.Incident90To100, config, NOW_DATE, () => true);
    // Then
    const steps = run.timeline?.steps ?? [];
    expect(steps[0]?.committed).toBe(true);
    expect(steps.slice(1).every((step) => step.decision.action === UnattendedAction.Keep)).toBe(true);
    expect(Math.max(...steps.map((step) => step.percents["work-a"] ?? 0))).toBe(90);
  });

  it("given an injected outcome where no swap ever commits, when it runs, then the decision is repeated every minute and the account ends blocked", () => {
    // When
    const run = runScenario(ScenarioName.Incident90To100, config, NOW_DATE, () => false);
    // Then
    const steps = run.timeline?.steps ?? [];
    expect(steps.every((step) => step.activeId === "work-a")).toBe(true);
    expect(steps.every((step) => step.decision.action === UnattendedAction.Swap)).toBe(true);
    expect(steps.at(-1)?.decision.reason).toBe(UnattendedReason.ExitBlocked);
  });
});

describe("pro-exhausting", () => {
  it("given fifteen agents, when it runs, then the Pro destination is skipped for its short runway and the larger window is chosen", () => {
    // When
    const run = runScenario(ScenarioName.ProExhausting, config, NOW_DATE);
    // Then
    expect(run.decision.action).toBe(UnattendedAction.Swap);
    expect(run.decision.to).toBe("work-b");
    expect(run.decision.followUpSoon).toBe(false);
    expect(run.decision.message).toContain(
      "Skipped for a short runway under the current load: personal (about 11 min).",
    );
    expect(
      run.decision.ranking.find((entry) => entry.accountId === "personal")?.runway?.minutes,
    ).toBeLessThan(15);
    expect(
      run.decision.ranking.find((entry) => entry.accountId === "work-b")?.runway?.minutes,
    ).toBeGreaterThan(15);
  });

  it("given a configured minimum runway so high that nobody lasts it, when it runs, then it warns and flags a follow-up", () => {
    // When
    const run = runScenario(ScenarioName.ProExhausting, { ...config, minRunwayMinutes: 120 }, NOW_DATE);
    // Then
    expect(run.decision.to).toBe("work-b");
    expect(run.decision.followUpSoon).toBe(true);
    expect(run.decision.message).toContain("Warning: no candidate lasts 120 min under the current load");
  });
});

describe("pro-burst-after-swap", () => {
  it("given a stopped Max account with twelve agents, when it runs, then the load does not go to the Pro window that burns about 8 points per minute", () => {
    // When
    const run = runScenario(ScenarioName.ProBurstAfterSwap, config, NOW_DATE);
    // Then: the Pro window would last 12.5 min on its own burn; the other Max account lasts
    expect(run.decision.action).toBe(UnattendedAction.Swap);
    expect(run.decision.to).toBe("work-b");
    expect(run.decision.followUpSoon).toBe(false);
    expect(run.decision.message).toContain(
      "Skipped for a short runway at the estimated load: personal (about 13 min)",
    );
    expect(run.decision.message).toContain(
      "estimated from a conservative assumed load of 1 point per minute",
    );
    const personal = run.decision.ranking.find((entry) => entry.accountId === "personal");
    expect(personal?.runway).toMatchObject({ loadSource: "candidate-profile", loadPerMinute: 8 });
    expect(run.decision.ranking.find((entry) => entry.accountId === "work-b")?.runway?.loadSource).toBe(
      "default-floor",
    );
  });

  it("given the other Max account is gone, when it runs, then the Pro window is used with a short 'about N min' estimate and a follow-up", () => {
    // Given: a scenario with the same accounts but without work-b
    const spec = {
      title: "only the Pro window serves",
      accounts: [
        {
          id: "work-a",
          class: "work",
          plan: "max",
          size: 5,
          fivePercent: 97,
          fiveResetMinutes: 30,
          weekPercent: 93,
          weekResetMinutes: 4 * 24 * 60,
        },
        {
          id: "personal",
          class: "personal",
          plan: "pro",
          size: 1,
          fivePercent: 0,
          fiveResetMinutes: 300,
          weekPercent: 20,
          weekResetMinutes: 4 * 24 * 60,
          profile: { p90PerMinute: 8, observations: 8 },
        },
      ],
      activeId: "work-a",
      load: () => 0,
      historyMinutes: 10,
      lastSwapMinutesAgo: 40,
      durationMinutes: 0,
      folders: ["/home/user/projects/app-1"],
    } satisfies TimelineSpec;
    // When
    const decision = runTimeline(spec, config, NOW_DATE).steps[0]?.decision;
    // Then
    expect(decision?.to).toBe("personal");
    expect(decision?.followUpSoon).toBe(true);
    expect(decision?.message).toContain("estimated from its own recent burn");
    expect(decision?.message).toContain("it will last about 13 min");
  });

  it("given the scenario is formatted, when it is printed, then the origin of the load estimate is shown", () => {
    // Given
    const run = runScenario(ScenarioName.ProBurstAfterSwap, config, NOW_DATE);
    // When
    const text = formatScenario({ version: 1, simulated: true, configFound: false, run }, "UTC").join("\n");
    // Then
    expect(text).toContain("Scenario pro-burst-after-swap");
    expect(text).toContain("Runway at the estimated load: work-b about 1 h; personal about 13 min.");
  });
});

describe("rising-43", () => {
  it("given 43% rising fast right after a swap 12 min ago, when it runs, then it returns to the preferred class at once", () => {
    // When
    const run = runScenario(ScenarioName.Rising43, config, NOW_DATE);
    // Then
    expect(run.lastSwapAt).toBe(new Date(NOW_MS - 12 * MIN).toISOString());
    expect(run.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ReturnPreferred,
      to: "work-b",
    });
    expect(run.timeline?.steps).toHaveLength(1);
  });
});

describe("runTimeline", () => {
  const spec: TimelineSpec = {
    title: "calm",
    accounts: [
      {
        id: "a",
        class: "work",
        plan: null,
        size: 1,
        fivePercent: 10,
        fiveResetMinutes: 120,
        weekPercent: 10,
        weekResetMinutes: 5000,
      },
      {
        id: "b",
        class: "work",
        plan: null,
        size: 2,
        fivePercent: 10,
        fiveResetMinutes: 120,
        weekPercent: 10,
        weekResetMinutes: 5000,
      },
    ],
    activeId: "a",
    load: () => 1,
    historyMinutes: 5,
    lastSwapMinutesAgo: null,
    durationMinutes: 3,
  };

  it("given a calm load and no previous swap, when it runs, then the active account rises one point per minute and nothing swaps", () => {
    // When
    const run = runTimeline(spec, config, NOW_DATE);
    // Then
    expect(run.steps.map((step) => step.percents.a)).toEqual([10, 11, 12, 13]);
    expect(
      run.steps.every((step) => step.committed === null && step.decision.action === UnattendedAction.Keep),
    ).toBe(true);
    expect(run.now).toBe(NOW);
  });

  it("given a swap that commits, when the load moves to a window twice as large, then it rises half as fast", () => {
    // Given
    const hot: TimelineSpec = {
      ...spec,
      activeId: "a",
      accounts: spec.accounts.map((a) => (a.id === "a" ? { ...a, fivePercent: 95 } : a)),
    };
    // When
    const run = runTimeline(hot, config, NOW_DATE);
    // Then
    const swapped = run.steps.findIndex((step) => step.committed === true);
    expect(swapped).toBeGreaterThanOrEqual(0);
    const after = run.steps[swapped + 1];
    const before = run.steps[swapped + 2];
    expect(after?.activeId).toBe("b");
    expect((before?.percents.b ?? 0) - (after?.percents.b ?? 0)).toBeCloseTo(0.5, 5);
  });
});

describe("scenario output", () => {
  it("given the pro-exhausting scenario, when it is formatted, then each candidate's runway and the choice are shown", () => {
    // Given
    const run = runScenario(ScenarioName.ProExhausting, config, NOW_DATE);
    // When
    const text = formatScenario({ version: 1, simulated: true, configFound: false, run }, "UTC").join("\n");
    // Then
    expect(text).toContain("Scenario pro-exhausting");
    expect(text).toContain("swap to work-b (exit-threshold), committed");
    expect(text).toContain("Runway under the current load: work-b about 40 min; personal about 11 min.");
  });

  it("given the incident scenario, when it is formatted, then every minute of the timeline is listed with its outcome", () => {
    const run = runScenario(ScenarioName.Incident90To100, config, NOW_DATE);
    const text = formatScenario({ version: 1, simulated: true, configFound: true, run }, "UTC").join("\n");
    expect(text).toContain("Parameters: the ones from auto.json.");
    expect(text).toContain("t+0 min: work-a 90% (active)");
    expect(text).toContain("swap to personal (exit-threshold), not committed");
    expect(text).toContain("t+5 min: work-a 100% (active)");
    expect(text).toContain("swap to personal (exit-blocked), committed");
    expect(text).toContain(
      "t+6 min: work-a 100%, work-b 30%, personal 42% (active). keep (active-within-limit).",
    );
  });

  it("given the older scenarios, when they are formatted, then the destination sentence carries the runway", () => {
    const run = runScenario(ScenarioName.ParallelAgents, config, NOW_DATE);
    const text = formatScenario({ version: 1, simulated: true, configFound: false, run }, "UTC").join("\n");
    expect(text).toContain("It should last about");
  });

  it("given an auto.json in the home folder, when the scenario is simulated, then it reads the file and runs without touching anything else", async () => {
    // Given
    const home = await tempDir();
    const paths = resolvePaths({ CCA_HOME: home, CCA_USER_HOME: home });
    const stored = { ...config, enabled: true, minRunwayMinutes: 5 };
    await writeFile(paths.autoConfigFile, JSON.stringify(stored));
    // When
    const simulation = await simulateScenario(
      { paths, clock: new FakeClock(NOW_DATE) },
      ScenarioName.ProExhausting,
    );
    // Then: with a 5 min minimum even the small window "lasts", so the deadline order picks it
    expect(simulation.configFound).toBe(true);
    expect(simulation.run.decision.to).toBe("personal");
    const forced = await simulateScenario(
      { paths, clock: new FakeClock(NOW_DATE) },
      ScenarioName.Incident90To100,
      () => true,
    );
    expect(forced.run.timeline?.steps[0]?.committed).toBe(true);
  });

  it("given a ranking without a load estimate, when the simulation of the current state is formatted, then no runway is claimed", () => {
    // Given: a decision from the compact builder, no history
    const run = runScenario(ScenarioName.NearCeiling, config, NOW_DATE);
    const lines = formatSimulation(
      {
        version: 1,
        simulated: true,
        at: NOW,
        configFound: false,
        decision: run.decision,
        measurements: [],
        views: [],
      },
      "UTC",
    ).join("\n");
    // Then
    expect(lines).toContain("Destination ranking (in order of preference):");
    expect(lines).not.toContain("runway");
  });

  it("given a ranking with a runway, when the simulation of the current state is formatted, then the runway and its basis are shown", () => {
    const run = runScenario(ScenarioName.ProExhausting, config, NOW_DATE);
    const lines = formatSimulation(
      {
        version: 1,
        simulated: true,
        at: NOW,
        configFound: true,
        decision: run.decision,
        measurements: [],
        views: [],
      },
      "UTC",
    ).join("\n");
    expect(lines).toContain("runway about 40 min under the current load (size ratio 0.2, plan-prior)");
  });
});

describe("burn profiles in the history file", () => {
  it("given rising measurements, when they are recorded, then the profile is stored and loaded back", async () => {
    // Given
    const dir = await tempDir();
    const file = join(dir, "usage-history.json");
    const store = new UsageHistoryStore(file);
    const rising = Array.from({ length: 12 }, (_, index) =>
      sample("a", {
        five: 20 + index * 2,
        fiveReset: new Date(NOW_MS + 3_600_000).toISOString(),
        measuredAt: new Date(NOW_MS - (11 - index) * MIN).toISOString(),
      }),
    );
    // When
    await store.record(rising, NOW_DATE);
    // Then
    const profiles = await store.loadProfiles();
    expect(profiles.get("a")?.p90PerMinute).toBeCloseTo(2, 5);
    expect(profiles.get("a")?.observations).toBeGreaterThan(5);
  });

  it("given a later run with only flat measurements, when they are recorded, then the stored profile is kept", async () => {
    // Given
    const dir = await tempDir();
    const store = new UsageHistoryStore(join(dir, "usage-history.json"));
    const reset = new Date(NOW_MS + 3_600_000).toISOString();
    const rising = Array.from({ length: 12 }, (_, index) =>
      sample("a", {
        five: 20 + index * 2,
        fiveReset: reset,
        measuredAt: new Date(NOW_MS - (11 - index) * MIN - 7 * 3_600_000).toISOString(),
      }),
    );
    await store.record(rising, new Date(NOW_MS - 7 * 3_600_000));
    // When: 7 h later the rising points are pruned; flat ones come in
    await store.record([sample("a", { five: 10, fiveReset: reset })], NOW_DATE);
    // Then
    expect((await store.loadProfiles()).get("a")?.p90PerMinute).toBeCloseTo(2, 5);
  });

  it("given a profile that is a week old and nothing rising since, when recorded again, then it is dropped and the file has no profiles", async () => {
    // Given
    const dir = await tempDir();
    const file = join(dir, "usage-history.json");
    const store = new UsageHistoryStore(file);
    const longAgo = new Date(NOW_MS - 8 * 24 * 3_600_000);
    const reset = new Date(longAgo.getTime() + 3_600_000).toISOString();
    const rising = Array.from({ length: 12 }, (_, index) =>
      sample("a", {
        five: 20 + index * 2,
        fiveReset: reset,
        measuredAt: new Date(longAgo.getTime() - (11 - index) * MIN).toISOString(),
      }),
    );
    await store.record(rising, longAgo);
    // When
    await store.record(
      [sample("a", { five: 10, fiveReset: new Date(NOW_MS + 3_600_000).toISOString() })],
      NOW_DATE,
    );
    // Then
    expect((await store.loadProfiles()).size).toBe(0);
    expect(JSON.parse(await readFile(file, "utf8"))).not.toHaveProperty("profiles");
  });

  it("given a history file written before profiles existed, when it loads, then the measurements load and there are no profiles", async () => {
    // Given
    const dir = await tempDir();
    const file = join(dir, "usage-history.json");
    await writeFile(file, JSON.stringify({ version: 1, entries: { a: [sample("a", { five: 10 })] } }));
    const store = new UsageHistoryStore(file);
    // Then
    expect((await store.load()).get("a")).toHaveLength(1);
    expect((await store.loadProfiles()).size).toBe(0);
  });
});
