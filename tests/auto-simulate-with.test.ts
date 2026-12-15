import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PriorityPhase, PriorityStore } from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import type { UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { enable, FakeCommands, runCca, setup } from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

const HOUR = 3_600_000;

/** Work A is active at 70% of its 5 h window; Work B is empty: 85 keeps, 60 swaps. */
async function labAt70(): Promise<{ lab: Lab; commands: FakeCommands }> {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  const now = lab.clock.now();
  const reading = (accountId: string, five: number): UsageSample => ({
    accountId,
    measuredAt: now.toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: new Date(now.getTime() + 3 * HOUR).toISOString(),
    weeklyPercent: 10,
    weeklyResetsAt: new Date(now.getTime() + 4 * 24 * HOUR).toISOString(),
    blocked: false,
  });
  await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([
    reading("a", 70),
    reading("b", 0),
  ]);
  return { lab, commands };
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else files[path] = await readFile(path, "utf8");
    }
  };
  await walk(root);
  return files;
}

const parse = (out: string[]) => JSON.parse(out.join("\n"));

describe("cca auto simulate --with", () => {
  it("given 70% used and a saved threshold of 85, when simulating with thresholdPercent=60, then the decision changes from keep to swap and with is reported", async () => {
    // Given
    const { lab, commands } = await labAt70();
    await writeFile(
      lab.paths.autoConfigFile,
      JSON.stringify({
        ...JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")),
        thresholdPercent: 85,
      }),
    );
    // When
    const saved = parse((await runCca(lab, commands, ["simulate", "--json"])).out);
    const tried = parse(
      (await runCca(lab, commands, ["simulate", "--with", "thresholdPercent=60", "--json"])).out,
    );
    // Then
    expect(saved.decision).toMatchObject({ action: "keep" });
    expect(saved).not.toHaveProperty("with");
    expect(tried.decision).toMatchObject({ action: "swap", to: "b", reason: "exit-threshold" });
    expect(tried.with).toEqual({ thresholdPercent: 60 });
  });

  it("given several --with values, when simulating, then each is validated by the settings registry and all are reported", async () => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, [
      "simulate",
      "--with",
      "thresholdPercent=60",
      "--with",
      "burnExpiring=false",
      "--with",
      "preferClass=personal",
      "--json",
    ]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(parse(run.out).with).toEqual({
      thresholdPercent: 60,
      burnExpiring: false,
      preferClass: "personal",
    });
  });

  it("given a scenario, when simulating with a setting, then the scenario runs with it and reports with", async () => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, [
      "simulate",
      "--scenario",
      "near-ceiling",
      "--with",
      "thresholdPercent=60",
      "--json",
    ]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(parse(run.out).with).toEqual({ thresholdPercent: 60 });
  });

  it.each([
    ["thresholdPercent=abc", "invalid-value"],
    ["thresholdPercent=0", "invalid-value"],
    ["thresholdPercent=101", "invalid-value"],
    ["preferClass=other", "invalid-value"],
    ["burnExpiring=maybe", "invalid-value"],
    ["noSuchSetting=1", "unknown-setting"],
    ["thresholdPercent", "invalid-input"],
  ])(
    "given --with %s, when simulating as JSON, then it is a %s envelope with exit code 2",
    async (pair, code) => {
      // Given
      const { lab, commands } = await labAt70();
      // When
      const run = await runCca(lab, commands, ["simulate", "--with", pair, "--json"]);
      // Then
      expect(run.exitCode).toBe(2);
      expect(parse(run.out).error.code).toBe(code);
    },
  );

  it("given a bad --with, when simulating without --json, then the message goes to stderr with exit code 2", async () => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, ["simulate", "--with", "thresholdPercent=0"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("thresholdPercent");
    expect(run.out).toEqual([]);
  });

  it("given --with values, when simulating, then no file under the home changes and none is created", async () => {
    // Given
    const { lab, commands } = await labAt70();
    const before = await snapshot(lab.paths.home);
    // When
    await runCca(lab, commands, [
      "simulate",
      "--with",
      "thresholdPercent=60",
      "--with",
      "burnExpiring=false",
      "--json",
    ]);
    await runCca(lab, commands, [
      "simulate",
      "--scenario",
      "blocked",
      "--with",
      "thresholdPercent=60",
      "--json",
    ]);
    // Then
    expect(await snapshot(lab.paths.home)).toEqual(before);
  });

  it("given --with without --json, when simulating, then the text starts with the values used", async () => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, ["simulate", "--with", "thresholdPercent=60"]);
    // Then
    expect(run.out[0]).toBe("With: thresholdPercent=60.");
  });

  it("given the burn-expiring scenario, when simulating with weekExpiryEnabled=false, then the week is not burned and nothing is written", async () => {
    // Given
    const { lab, commands } = await labAt70();
    const before = await snapshot(lab.paths.home);
    // When
    const on = await runCca(lab, commands, ["simulate", "--scenario", "burn-expiring", "--json"]);
    const off = await runCca(lab, commands, [
      "simulate",
      "--scenario",
      "burn-expiring",
      "--with",
      "weekExpiryEnabled=false",
      "--json",
    ]);
    // Then
    expect(JSON.stringify(parse(on.out))).toContain('"reason":"burn-expiring"');
    expect(JSON.stringify(parse(off.out))).not.toContain('"reason":"burn-expiring"');
    expect(JSON.stringify(parse(off.out))).toContain('"reason":"exit-projected"');
    expect(parse(off.out).with).toEqual({ weekExpiryEnabled: false });
    expect(await snapshot(lab.paths.home)).toEqual(before);
  });

  it("given the saved switch off in auto-modes.json, when simulating the burn-expiring scenario, then it does not burn either", async () => {
    // Given
    const { lab, commands } = await labAt70();
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, weekExpiryEnabled: false }));
    // When
    const run = await runCca(lab, commands, ["simulate", "--scenario", "burn-expiring", "--json"]);
    // Then
    expect(JSON.stringify(parse(run.out))).not.toContain('"reason":"burn-expiring"');
  });

  it("given an account at 92% of its week resetting in 2 h, when simulating the live state with and without the switch, then the burn is only there with the switch on", async () => {
    // Given
    const { lab, commands } = await labAt70();
    const now = lab.clock.now();
    const reading = (accountId: string, five: number, week: number): UsageSample => ({
      accountId,
      measuredAt: now.toISOString(),
      source: "fixture",
      fiveHourPercent: five,
      fiveHourResetsAt: new Date(now.getTime() + 3 * HOUR).toISOString(),
      weeklyPercent: week,
      weeklyResetsAt: new Date(now.getTime() + 2 * HOUR).toISOString(),
      blocked: false,
    });
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([
      reading("a", 30, 92),
      reading("b", 0, 5),
    ]);
    // When
    const on = parse((await runCca(lab, commands, ["simulate", "--json"])).out);
    const off = parse(
      (await runCca(lab, commands, ["simulate", "--with", "weekExpiryEnabled=false", "--json"])).out,
    );
    // Then
    expect(on.decision).toMatchObject({ action: "keep", reason: "burn-expiring" });
    expect(off.decision).toMatchObject({ action: "keep", reason: "stay-near-reset" });
  });

  it.each([
    ["harvestWeekHours=7", "invalid-value"],
    ["harvestWeekHours=0", "invalid-value"],
    ["nearResetWeekHours=12", "invalid-value"],
  ])("given --with %s, when simulating, then it is refused like settings set", async (pair, code) => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, ["simulate", "--with", pair, "--json"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(parse(run.out).error.code).toBe(code);
  });

  it("given harvestWeekHours=20, when simulating, then it is accepted and reported", async () => {
    // Given
    const { lab, commands } = await labAt70();
    // When
    const run = await runCca(lab, commands, ["simulate", "--with", "harvestWeekHours=20", "--json"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(parse(run.out).with).toEqual({ harvestWeekHours: 20 });
  });

  it("given a priority holding the active account at 92%, when simulating, then the answer is priority-hold with the priority shown, and no file changes", async () => {
    // Given
    const { lab, commands } = await labAt70();
    const now = lab.clock.now();
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store(
      [
        { accountId: "a", five: 92 },
        { accountId: "b", five: 0 },
      ].map(({ accountId, five }) => ({
        accountId,
        measuredAt: now.toISOString(),
        source: "fixture",
        fiveHourPercent: five,
        fiveHourResetsAt: new Date(now.getTime() + 3 * HOUR).toISOString(),
        weeklyPercent: 10,
        weeklyResetsAt: new Date(now.getTime() + 4 * 24 * HOUR).toISOString(),
        blocked: false,
      })),
    );
    const without = parse((await runCca(lab, commands, ["simulate", "--json"])).out);
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      {
        accountId: "a",
        startedAt: now.toISOString(),
        until: new Date(now.getTime() + 3 * HOUR).toISOString(),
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
    const before = await snapshot(lab.paths.home);
    // When
    const run = await runCca(lab, commands, ["simulate", "--json"]);
    const text = await runCca(lab, commands, ["simulate"]);
    // Then
    expect(without.decision).toMatchObject({ action: "swap", reason: "exit-threshold" });
    expect(without).not.toHaveProperty("priority");
    expect(parse(run.out).decision).toMatchObject({ action: "keep", reason: "priority-hold" });
    expect(parse(run.out).priority).toMatchObject({
      active: true,
      priority: { accountId: "a", phase: "holding" },
    });
    expect(text.out.join("\n")).toContain("A priority is running:");
    expect(await snapshot(lab.paths.home)).toEqual(before);
  });
});
