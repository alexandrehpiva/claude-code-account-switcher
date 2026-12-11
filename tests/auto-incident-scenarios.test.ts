import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario, ScenarioName } from "../src/auto/scenarios.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import type { UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { NOW } from "./auto-decision-support.js";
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

// These scenarios wait for the first return; the move to the first account to return has its own tests.
const config = { ...defaultAutoConfig(), moveToFirstReturn: false };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("incident-all-blocked-then-restore (09/12, 22:00-22:11)", () => {
  const run = runScenario(ScenarioName.IncidentAllBlockedThenRestore, config, new Date(NOW));
  const steps = run.timeline?.steps ?? [];
  const returnMinute = 10.25;

  it("given all four accounts blocked, when it starts, then the first decision waits and says when the first account returns", () => {
    expect(steps[0]?.decision).toMatchObject({ action: UnattendedAction.Wait, comebackAccountId: "work-b" });
    expect(steps[0]?.decision.comebackAt?.toISOString()).toBe(
      new Date(Date.parse(NOW) + returnMinute * MINUTE).toISOString(),
    );
    expect(steps[0]?.decision.rejected.map((entry) => entry.accountId)).toEqual([
      "work-b",
      "work-c",
      "personal",
    ]);
  });

  it("given the schedule, when it waits, then no check is further apart than checkMaxSeconds and the one before the return is cut to the return", () => {
    const waits = steps.filter((step) => step.decision.action === UnattendedAction.Wait);
    expect(waits.map((step) => step.minute)).toEqual([0, 5, 10]);
    expect(waits.map((step) => step.nextCheckSeconds)).toEqual([300, 300, 20]);
    for (let index = 1; index < steps.length; index += 1) {
      expect((steps[index]?.minute ?? 0) - (steps[index - 1]?.minute ?? 0)).toBeLessThanOrEqual(5);
    }
  });

  it("given the first account returns, when the next tick lands, then the swap happens at that tick, less than a minute after the reset", () => {
    const swap = steps.find((step) => step.decision.action === UnattendedAction.Swap);
    expect(swap?.decision).toMatchObject({ reason: UnattendedReason.ExitBlocked, to: "work-b" });
    expect(swap?.committed).toBe(true);
    expect(swap?.minute).toBe(11);
    expect((swap?.minute ?? 0) - returnMinute).toBeGreaterThan(0);
    expect((swap?.minute ?? 0) - returnMinute).toBeLessThanOrEqual(1);
    expect(steps.at(-1)?.activeId).toBe("work-b");
  });
});

describe("candidate-ignored-before-block", () => {
  it("given the active account at 92% with agents in parallel, when it decides, then it leaves for the candidate with headroom before the block and lists the others as rejected", () => {
    // When
    const run = runScenario(ScenarioName.CandidateIgnoredBeforeBlock, config, new Date(NOW));
    // Then
    const decision = run.decision;
    expect(decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitThreshold,
      to: "work-b",
    });
    expect(decision.fromWorst?.percent).toBeLessThan(100);
    expect(decision.rejected).toEqual([
      { accountId: "work-c", reason: expect.stringMatching(/^blocked-until /) },
      { accountId: "personal", reason: "projected-short-runway" },
    ]);
    expect(run.timeline?.steps[0]?.committed).toBe(true);
  });

  it("given the candidate was last measured 20 min ago, past the 5 min cache TTL, when the active account reaches 92%, then the candidate is still used, from its last reading (a parked account cannot be measured live)", async () => {
    // Given: `b` is parked in the vault with no folder: nothing re-measures it, and its cache entry has expired
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const start = lab.clock.now();
    const reading: UsageSample = {
      accountId: "b",
      measuredAt: start.toISOString(),
      source: "fixture",
      fiveHourPercent: 1,
      fiveHourResetsAt: new Date(start.getTime() + 4 * HOUR).toISOString(),
      weeklyPercent: 33,
      weeklyResetsAt: new Date(start.getTime() + 4 * 24 * HOUR).toISOString(),
      blocked: false,
    };
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([reading]);
    await new UsageHistoryStore(lab.paths.usageHistoryFile).record([reading], start);
    lab.clock.advance(20 * MINUTE);
    await seedUsage(lab, "a", 92, 40, Math.round(lab.clock.now().getTime() / 1000) + 3 * 3600);
    // When
    await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ action: "swap", reason: "exit-threshold", to: "b" });
  });
});

describe("cca auto simulate --scenario with the incident scenarios", () => {
  it("given each new scenario, when the CLI runs it, then it prints without error and shows the schedule and the rejected accounts", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.autoConfigFile, JSON.stringify(config));
    // When
    const blocked = await runCca(lab, new FakeCommands(), [
      "simulate",
      "--scenario",
      "incident-all-blocked-then-restore",
    ]);
    const ignored = await runCca(lab, new FakeCommands(), [
      "simulate",
      "--scenario",
      "candidate-ignored-before-block",
    ]);
    // Then
    expect(blocked.exitCode).toBe(0);
    expect(blocked.out.join("\n")).toContain("Next check in 300 s.");
    expect(blocked.out.join("\n")).toContain("swap to work-b (exit-blocked), committed");
    expect(ignored.exitCode).toBe(0);
    expect(ignored.out.join("\n")).toContain("swap to work-b (exit-threshold), committed");
    expect(ignored.out.join("\n")).toContain("Rejected: work-c (blocked-until");
  });
});
