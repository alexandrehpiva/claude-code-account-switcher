import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { CheckReason, checkIntervalAfter } from "../src/auto/check-interval.js";
import { UnattendedAction } from "../src/auto/unattended-decision.js";
import { decideCapacity, risingHistory } from "./auto-capacity-support.js";
import { at, HOUR } from "./auto-decision-support.js";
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
import { patchConfig, recordRise, SECOND, setLastSwap, setPlans } from "./incident-support.js";

const ONE_HOUR_FIVE = at(2 * HOUR);
const FAR_WEEK = at(72 * HOUR);

describe("the run wires the learned burn profiles into the decision", () => {
  it("given stored profiles that say `c` has a window 5x smaller than `b`, when the active account passes the threshold with no recent rate, then the run skips `c` for `b`", async () => {
    // Given: a is active at 91% with no usable rate; the stored profiles are the only source of load and ratio
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
      { id: "c", cls: "personal", label: "Personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 91);
    await seedUsage(lab, "b", 40);
    await seedUsage(lab, "c", 20);
    const updatedAt = lab.clock.now().toISOString();
    await writeFile(
      lab.paths.usageHistoryFile,
      JSON.stringify({
        version: 1,
        entries: {},
        profiles: {
          a: { peakPerMinute: 8, p90PerMinute: 6, observations: 12, updatedAt },
          b: { peakPerMinute: 2, p90PerMinute: 1.2, observations: 12, updatedAt },
          c: { peakPerMinute: 8, p90PerMinute: 6, observations: 12, updatedAt },
        },
      }),
    );
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then: without the profiles `c` (emptier, same deadline) would have been chosen
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision?.message).toContain("Skipped for a short runway");
    expect(decision?.message).toContain("c (");
  });

  it("given a rising active account, when a run applies, then the history file keeps the learned profiles for the next run", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await recordRise(lab, "a", 60, 2, 10);
    await seedUsage(lab, "a", 60);
    await seedUsage(lab, "b", 10);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    const stored = JSON.parse(await readFile(lab.paths.usageHistoryFile, "utf8")) as {
      profiles?: Record<string, { p90PerMinute: number }>;
    };
    expect(stored.profiles?.a?.p90PerMinute).toBeGreaterThan(0);
  });
});

describe("a decision with no lasting destination makes the next check soon", () => {
  const params = { ...defaultAutoConfig(), checkMinSeconds: 45, checkMaxSeconds: 600 };

  it("given every destination shorter than the minimum runway, when the interval is derived, then it is the short one even though the account is far from its exit", () => {
    // Given: a rising small account and two small destinations
    const history = risingHistory(91, 6, 10, ONE_HOUR_FIVE, FAR_WEEK, 30);
    const decision = decideCapacity({
      active: "a",
      accounts: [
        { id: "a", plan: "pro", win: { five: 91, fiveReset: ONE_HOUR_FIVE, week: 30, weekReset: FAR_WEEK } },
        { id: "b", plan: "pro", win: { five: 30, fiveReset: ONE_HOUR_FIVE, week: 30, weekReset: FAR_WEEK } },
      ],
      history,
      lastSwapMinutesAgo: 60,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.followUpSoon).toBe(true);
    expect(checkIntervalAfter(decision, params)).toEqual({ seconds: 45, reason: CheckReason.Urgent });
    expect(checkIntervalAfter({ ...decision, followUpSoon: false }, params).seconds).toBeGreaterThan(0);
  });

  it("given two Pro-like accounts under a heavy load, when the run swaps, then the next check is recorded at the short interval", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await patchConfig(lab, { checkMinSeconds: 45, checkMaxSeconds: 600 });
    await setPlans(lab, { a: "pro", b: "pro" });
    await recordRise(lab, "a", 91, 6, 5);
    await seedUsage(lab, "a", 91);
    await seedUsage(lab, "b", 30);
    await setLastSwap(lab, 60);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(run.out.join("\n")).toContain("Checking again soon");
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(Date.parse(state.nextCheckAt ?? "") - lab.clock.now().getTime()).toBe(45 * SECOND);
  });
});
