// The switch "use the week that is about to expire" (auto-modes.json) reaches every place that decides: the router
// judge, the priority status, the simulation and the texts that describe what auto-swap does.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { priorityStatus } from "../src/auto/priority-status.js";
import { PriorityPhase, PriorityStore } from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import type { UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { ClaudeCapacityJudge } from "../src/router/claude-capacity.js";
import { setup } from "./auto-unattended-support.js";
import { account, seedRegistry, seedSwapState } from "./integration-support.js";
import { FakeClock, makeSandbox, NOW } from "./registry-support.js";
import { FakeProcesses, seedUsageCache } from "./router-support.js";

const HOUR_MS = 3_600_000;
const SWITCH_OFF = JSON.stringify({ version: 1, weekExpiryEnabled: false });

describe("the week switch in the router judge", () => {
  async function judgeWith(switchOff: boolean): Promise<string> {
    const box = await makeSandbox();
    try {
      const clock = new FakeClock(NOW);
      await seedRegistry(box, [account("work-a", { class: "work" }), account("work-b", { class: "work" })]);
      await seedSwapState(box, "work-a", {
        "work-a": { state: "active" } as const,
        "work-b": { state: "parked" } as const,
      });
      const measured = new Date(NOW.getTime() - 60_000);
      const usage = (id: string, five: number, week: number): UsageSample => ({
        accountId: id,
        measuredAt: measured.toISOString(),
        source: "usage-command",
        fiveHourPercent: five,
        fiveHourResetsAt: new Date(NOW.getTime() + 3 * HOUR_MS).toISOString(),
        weeklyPercent: week,
        weeklyResetsAt: new Date(NOW.getTime() + 2 * HOUR_MS).toISOString(),
        blocked: false,
      });
      await seedUsageCache(box, [usage("work-a", 30, 92), usage("work-b", 5, 5)], measured);
      if (switchOff) await writeFile(box.paths.autoModesFile, SWITCH_OFF);
      const verdict = await new ClaudeCapacityJudge({
        paths: box.paths,
        clock,
        commands: new FakeProcesses(),
      }).assess(null);
      return verdict.basis;
    } finally {
      await box.cleanup();
    }
  }

  it("given the active week at 92% resetting in 2 h, when the switch is on, then the judge keeps it to burn the week", async () => {
    // Given / When
    const basis = await judgeWith(false);
    // Then
    expect(basis).toBe("keep/burn-expiring");
  });

  it("given the same state, when the switch is off, then the judge no longer sees a week to burn", async () => {
    // Given / When
    const basis = await judgeWith(true);
    // Then
    expect(basis).not.toBe("keep/burn-expiring");
  });
});

describe("the week switch in priority status", () => {
  async function expiringWith(switchOff: boolean) {
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const now = lab.clock.now();
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      {
        accountId: "a",
        startedAt: now.toISOString(),
        until: new Date(now.getTime() + 5 * HOUR_MS).toISOString(),
        stopAtPercent: 100,
        phase: PriorityPhase.Holding,
        phaseSince: now.toISOString(),
        waiting: null,
        relayingTo: null,
        returnAt: null,
        origin: Origin.App,
      },
      now,
    );
    const sample = (id: string, five: number, week: number, weekResetHours: number): UsageSample => ({
      accountId: id,
      measuredAt: now.toISOString(),
      source: "fixture",
      fiveHourPercent: five,
      fiveHourResetsAt: new Date(now.getTime() + 3 * HOUR_MS).toISOString(),
      weeklyPercent: week,
      weeklyResetsAt: new Date(now.getTime() + weekResetHours * HOUR_MS).toISOString(),
      blocked: false,
    });
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock, HOUR_MS).store([
      sample("a", 20, 30, 120),
      sample("b", 10, 60, 6),
    ]);
    if (switchOff) await writeFile(lab.paths.autoModesFile, SWITCH_OFF);
    return (await priorityStatus({ paths: lab.paths, clock: lab.clock })).expiringElsewhere;
  }

  it("given another account whose week resets in 6 h with 40% left, when the switch is on, then expiringElsewhere names it", async () => {
    // Given / When
    const elsewhere = await expiringWith(false);
    // Then
    expect(elsewhere).toMatchObject({ accountId: "b", weekLeftPercent: 40 });
  });

  it("given the same state, when the switch is off, then expiringElsewhere is null", async () => {
    // Given / When
    const elsewhere = await expiringWith(true);
    // Then
    expect(elsewhere).toBeNull();
  });
});
