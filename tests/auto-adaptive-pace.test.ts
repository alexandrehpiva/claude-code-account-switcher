import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLD_PERCENT, defaultAutoConfig } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { CheckReason, checkIntervalAfter } from "../src/auto/check-interval.js";
import { floorSeconds, intervalByDistance, lookaheadMinutes } from "../src/auto/check-pace.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, decide, FAR, MIN } from "./auto-decision-support.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";

const PARAMS = defaultAutoConfig();
const EXIT = DEFAULT_THRESHOLD_PERCENT;
const WEEK_RESET = at(3 * 24 * 60 * MIN);

function paceAt(percent: number, rate: number | null = null): number {
  return intervalByDistance(EXIT - percent, rate, PARAMS);
}

describe("the swap threshold", () => {
  it("given the default configuration, when it is read, then the threshold is 85%", () => {
    expect(PARAMS.thresholdPercent).toBe(85);
  });

  it("given the 5 h window at 85% and another account free, when it decides, then it swaps (threshold of the 5 h window)", () => {
    // When
    const decision = decide({
      active: { five: 85, fiveReset: at(3 * 60 * MIN), week: 20, weekReset: FAR },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
  });

  it("given the week at 85% and the 5 h window calm, when it decides, then it swaps (threshold of the week)", () => {
    // When
    const decision = decide({
      active: { five: 10, fiveReset: at(3 * 60 * MIN), week: 85, weekReset: FAR },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
  });

  it("given the 5 h window at 84% and not rising, when it decides, then it stays", () => {
    // When
    const decision = decide({
      active: { five: 84, fiveReset: at(3 * 60 * MIN), week: 20, weekReset: FAR },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });
});

describe("adaptive pace of the active account", () => {
  it("given the scale below 60%, when it computes the interval, then it is 5 minutes", () => {
    expect(paceAt(20)).toBe(300);
    expect(paceAt(59)).toBe(300);
  });

  it("given 60 to 75%, when it computes the interval, then it is 2 minutes", () => {
    expect(paceAt(60)).toBe(120);
    expect(paceAt(75)).toBe(120);
  });

  it("given 75 to 85%, when it computes the interval, then it is between the minimum and 60 s, shrinking as it nears the exit", () => {
    const seconds = [76, 78, 80, 82, 84, 84.9].map((percent) => paceAt(percent));
    expect(seconds.every((value) => value >= PARAMS.checkMinSeconds && value <= 60)).toBe(true);
    expect([...seconds].sort((a, b) => b - a)).toEqual(seconds);
    expect(paceAt(84.9)).toBeLessThanOrEqual(PARAMS.checkMinSeconds + 1);
  });

  it("given the exit reached, when it computes the interval, then it is the minimum", () => {
    expect(paceAt(85)).toBe(PARAMS.checkMinSeconds);
    expect(paceAt(97)).toBe(PARAMS.checkMinSeconds);
  });

  it("given a fast rise far from the exit, when it computes the interval, then the speed shortens it below the usage band", () => {
    // Given: 45 points to go at 6 points/min = 7.5 min; a sixth of it is 75 s
    expect(paceAt(40, 6)).toBe(75);
    expect(paceAt(40, null)).toBe(300);
  });

  it("given a measurement that takes 30 s, when it asks for the floor, then no interval is promised below the measurement itself", () => {
    expect(floorSeconds(PARAMS)).toBe(32);
    expect(lookaheadMinutes(1, 5, PARAMS)).toBeCloseTo((32 + 30) / 60, 5);
  });

  it("given decisions at 50%, 70% and 80% with the same calm rate, when it derives the interval, then it shortens as usage grows", () => {
    // Given
    const interval = (five: number) =>
      checkIntervalAfter(
        decide({
          active: { five, fiveReset: at(3 * 60 * MIN), week: 10, weekReset: FAR },
          config: { thresholdPercent: 85 },
        }),
        PARAMS,
      );
    // Then
    expect(interval(50)).toEqual({ seconds: 300, reason: CheckReason.Idle });
    expect(interval(70)).toEqual({ seconds: 120, reason: CheckReason.Pressure });
    expect(interval(80).seconds).toBeLessThan(60);
    expect(interval(80).reason).toBe(CheckReason.Pressure);
  });
});

describe("projection to the threshold before the next measurement", () => {
  const rising = (now: number, perMinute: number) => ({
    active: { five: now, fiveReset: at(3 * 60 * MIN), week: 10, weekReset: FAR },
    history: [10, 8, 6, 4, 2].map((minutesAgo) => ({
      five: now - perMinute * minutesAgo,
      fiveReset: at(3 * 60 * MIN),
      week: 10,
      weekReset: FAR,
      measuredAt: at(-minutesAgo * MIN),
    })),
    config: { thresholdPercent: 85 },
  });

  it("given 82% rising 3 points a minute, when it decides, then it leaves now because it would cross 85% before the next reading", () => {
    // When
    const decision = decide(rising(82, 3));
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(decision.plan?.reachesExitBeforeNextCheck).toBe(true);
    expect(decision.message).toContain("before the next reading");
  });

  it("given 70% rising 0.3 points a minute, when it decides, then it stays (the next reading comes first)", () => {
    // When
    const decision = decide(rising(70, 0.3));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.plan?.reachesExitBeforeNextCheck).toBe(false);
  });

  it("given 82% not rising, when it decides, then it stays", () => {
    // When
    const decision = decide({
      active: { five: 82, fiveReset: at(3 * 60 * MIN), week: 10, weekReset: FAR },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the window resets before the next reading, when it rises fast, then it does not leave for a crossing that will not happen", () => {
    // Given: 82% rising fast, but the 5 h window resets in 20 s
    const spec = rising(82, 3);
    const decision = decide({ ...spec, active: { ...spec.active, fiveReset: at(20_000) } });
    // Then
    expect(decision.plan?.reachesExitBeforeNextCheck).toBe(false);
  });
});

describe("scheduled runs: the interval really shortens", () => {
  async function labWithSpare() {
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "b", 5, 5);
    return { lab, commands };
  }

  it("given the account climbing across scheduled runs, when they run, then each recorded wait is shorter than the one before", async () => {
    // Given
    const { lab, commands } = await labWithSpare();
    const store = new AutoStateStore(lab.paths.autoStateFile);
    const waits: number[] = [];
    // When: readings at the moments the previous run asked for
    for (const [percent, advance] of [
      [50, 300],
      [52, 300],
      [62, 120],
      [66, 0],
    ] as const) {
      await seedUsage(lab, "a", percent, 10);
      const before = lab.clock.now().getTime();
      await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
      waits.push(Math.round((Date.parse((await store.load()).nextCheckAt ?? "") - before) / 1000));
      lab.clock.advance(advance * 1000);
    }
    // Then
    expect(waits[0]).toBe(300);
    expect(waits[1]).toBe(300);
    expect(waits[2]).toBeLessThanOrEqual(120);
    expect(waits[3]).toBeLessThan(waits[2] ?? 0);
    expect(await activeId(lab)).toBe("a");
    expect((await readEvents(lab)).some((event) => event.type === "auto.swap")).toBe(false);
  });

  it("given the account at 80%, when a scheduled run is due, then it stays and measures again every few seconds instead of waiting for the next tick", async () => {
    // Given
    const { lab, commands } = await labWithSpare();
    await seedUsage(lab, "a", 80, 10);
    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then: one log line per measurement, spaced by the pace of 80% (about 35 s), for the 10 min a burst may last
    const measured = run.out.filter((line) => line.includes("keep:"));
    expect(measured.length).toBeGreaterThanOrEqual(10);
    const stamps = measured.map((line) => Date.parse(line.slice(1, 25)));
    const gaps = stamps.slice(1).map((value, index) => (value - (stamps[index] ?? 0)) / 1000);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(45);
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10);
  });

  it("given a measurement lock held by a live run, when a scheduled run is due, then it does not measure", async () => {
    // Given
    const { lab, commands } = await labWithSpare();
    await seedUsage(lab, "a", 80, 10);
    await writeFile(
      join(lab.paths.home, "auto-measure.lock"),
      JSON.stringify({
        pid: process.pid,
        token: "t",
        startedAt: lab.clock.now().toISOString(),
        holder: "scheduled",
      }),
    );
    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then
    expect(run.out.filter((line) => line.includes("keep:"))).toHaveLength(0);
  });
});
