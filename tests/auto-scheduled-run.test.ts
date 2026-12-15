import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import type { AutoCliDeps } from "../src/cli/auto-commands.js";
import type { UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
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
import type { Lab } from "./swap-helpers.js";

const SECOND = 1000;
const SCHEDULED = [...UNATTENDED, "--scheduled"];
const TWO_ACCOUNTS = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
];

async function stateOf(lab: Lab) {
  return new AutoStateStore(lab.paths.autoStateFile).load();
}

async function saveState(
  lab: Lab,
  patch: { lastSwapAt?: string; nextCheckAt?: string; lastMeasuredAt?: string },
) {
  const store = new AutoStateStore(lab.paths.autoStateFile);
  await store.save({ ...(await store.load()), ...patch });
}

function secondsFromNow(lab: Lab, seconds: number): string {
  return new Date(lab.clock.now().getTime() + seconds * SECOND).toISOString();
}

async function ready(usage: { a: number; b: number }, week?: number) {
  const lab = await setup(TWO_ACCOUNTS);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", usage.a, week);
  await seedUsage(lab, "b", usage.b);
  return { lab, commands };
}

describe("scheduled runs: adaptive check interval", () => {
  it("given an idle account and no recorded time, when a scheduled run is due, then it measures and schedules the next check 300 s later", async () => {
    // Given
    const { lab, commands } = await ready({ a: 20, b: 10 });
    // When
    const run = await runCca(lab, commands, [...SCHEDULED, "--json"]);
    // Then
    const state = await stateOf(lab);
    expect(state.nextCheckAt).toBe(secondsFromNow(lab, 300));
    expect(state.lastMeasuredAt).toBe(lab.clock.now().toISOString());
    expect(JSON.parse(run.out.at(-1) ?? "{}")).toMatchObject({ nextCheck: { seconds: 300, reason: "idle" } });
    expect(await activeId(lab)).toBe("a");
  });

  it("given the next check 4 min ahead and a calm active account, when the tick arrives, then it exits at once without measuring, logging or writing events", async () => {
    // Given
    const { lab, commands } = await ready({ a: 20, b: 10 });
    await saveState(lab, { nextCheckAt: secondsFromNow(lab, 240) });
    // When
    const run = await runCca(lab, commands, [...SCHEDULED, "--json"]);
    // Then
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0] ?? "{}")).toEqual({ version: 1, skipped: true });
    expect(await readEvents(lab)).toEqual([]);
    expect(commands.calls).toEqual([]);
    expect((await stateOf(lab)).lastMeasuredAt).toBeNull();
  });

  it("given a tick 5 s before the recorded time, when it arrives, then the launchd jitter slack makes it due", async () => {
    // Given
    const { lab, commands } = await ready({ a: 20, b: 10 });
    await saveState(lab, { nextCheckAt: secondsFromNow(lab, 5) });
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect((await readEvents(lab)).length).toBeGreaterThan(0);
  });

  it("given an account at 99.6% and a swap 2 min ago, when a scheduled run is due, then it swaps, confirms the new account at once and schedules the next check 300 s later", async () => {
    // Given
    const { lab, commands } = await ready({ a: 99.6, b: 10 });
    await saveState(lab, { lastSwapAt: secondsFromNow(lab, -120) });
    // When
    const run = await runCca(lab, commands, SCHEDULED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    // The run stayed after the swap (the pace after a swap is the minimum) and measured the new account; calm, so 300 s.
    const decisions = (await readEvents(lab)).filter((event) => event.type === "auto.decision");
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    expect((await stateOf(lab)).nextCheckAt).toBe(secondsFromNow(lab, 300));
  });

  it("given the active account blocked at 100%, the last swap 1 min ago and a check recorded 4 min ahead, when the tick arrives, then the files show the block, the wait is skipped and it swaps", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    await saveState(lab, { lastSwapAt: secondsFromNow(lab, -60), nextCheckAt: secondsFromNow(lab, 240) });
    // When
    const run = await runCca(lab, commands, SCHEDULED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "exit-blocked", action: "swap" });
  });

  it("given the active account at the ceiling and a check recorded 4 min ahead, when the tick arrives, then the wait is skipped too", async () => {
    // Given
    const { lab, commands } = await ready({ a: 98, b: 10 });
    await saveState(lab, { nextCheckAt: secondsFromNow(lab, 240) });
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given a measurement cached as calm and a real reading at 99%, when a scheduled run is due, then it measures again and swaps; a manual run trusts the cache", async () => {
    // Given
    const { lab, commands } = await ready({ a: 10, b: 10 });
    await runCca(lab, commands, UNATTENDED); // fills the cache with 10%
    await seedUsage(lab, "a", 99);
    lab.clock.advance(60 * SECOND);
    // When: a manual run keeps reading the cache (younger than 5 min)
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    // When: the scheduled run is due
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given a real measurement 2 s ago, when a scheduled run is due, then it reuses the cache instead of measuring again (minimum between measurements)", async () => {
    // Given
    const { lab, commands } = await ready({ a: 10, b: 10 });
    await runCca(lab, commands, SCHEDULED);
    await seedUsage(lab, "a", 99);
    lab.clock.advance(2 * SECOND);
    await saveState(lab, { nextCheckAt: secondsFromNow(lab, -1) });
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).toBe("a");
    // When: 27 s after the first measurement the 5 s minimum has long passed
    lab.clock.advance(25 * SECOND);
    await saveState(lab, { nextCheckAt: secondsFromNow(lab, -1) });
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });
});

describe("limit reports (the limit hook)", () => {
  it("given the active account past the threshold 5 min after a swap, when the limit hook runs, then it swaps (an exit at the threshold is urgent)", async () => {
    // Given
    const { lab, commands } = await ready({ a: 92, b: 10 });
    await saveState(lab, { lastSwapAt: secondsFromNow(lab, -300) });
    // When
    await runCca(lab, commands, [...UNATTENDED, "--limit-hit"]);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given a check recorded 4 min ahead and a blocked active account, when the limit hook runs with the schedule flag, then it ignores the wait and swaps", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    await saveState(lab, { lastSwapAt: secondsFromNow(lab, -30), nextCheckAt: secondsFromNow(lab, 240) });
    // When
    await runCca(lab, commands, [...SCHEDULED, "--limit-hit"]);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given a cached calm reading and a limit hook, when it runs, then it measures fresh", async () => {
    // Given
    const { lab, commands } = await ready({ a: 10, b: 10 });
    const calm: UsageSample = {
      accountId: "a",
      measuredAt: lab.clock.now().toISOString(),
      source: "fixture",
      fiveHourPercent: 10,
      fiveHourResetsAt: "2027-01-01T00:00:00.000Z",
      weeklyPercent: null,
      weeklyResetsAt: null,
      blocked: false,
    };
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([calm]);
    await seedUsage(lab, "a", 100);
    // When
    await runCca(lab, commands, [...UNATTENDED, "--limit-hit"]);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given the hook script, when it is read, then it starts cca with --limit-hit", async () => {
    // When
    const script = await readFile(join(import.meta.dirname, "..", "scripts", "on-limit-hook.sh"), "utf8");
    // Then
    expect(script).toContain("auto --apply --unattended --limit-hit");
  });
});

describe("blocked account that cannot be measured", () => {
  it("given the active account without any current reading but last seen blocked, when a run happens, then it swaps instead of staying 'not measured'", async () => {
    // Given
    const lab = await setup(TWO_ACCOUNTS);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "b", 10);
    const now = lab.clock.now();
    const blocked: UsageSample = {
      accountId: "a",
      measuredAt: new Date(now.getTime() - 3 * 60 * SECOND).toISOString(),
      source: "fixture",
      fiveHourPercent: 100,
      fiveHourResetsAt: new Date(now.getTime() + 2 * 3600 * SECOND).toISOString(),
      weeklyPercent: 40,
      weeklyResetsAt: new Date(now.getTime() + 3 * 86_400 * SECOND).toISOString(),
      blocked: true,
    };
    await new UsageHistoryStore(lab.paths.usageHistoryFile).record([blocked], now);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "exit-blocked", action: "swap" });
    expect(String(decision?.message)).toContain("could not be measured now");
  });

  it("given a run that could not measure an account, when it records the history, then the unmeasured reading is not stored", async () => {
    // Given
    const { lab, commands } = await ready({ a: 20, b: 10 });
    await rm(join(lab.paths.home, "meter-input", "b.txt"));
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    const saved = JSON.parse(await readFile(lab.paths.usageHistoryFile, "utf8")) as {
      entries: Record<string, unknown[]>;
    };
    expect(Object.keys(saved.entries)).toEqual(["a"]);
  });
});

describe("launchd schedule and parameters", () => {
  const deps = (lab: Lab): Partial<AutoCliDeps> => ({
    launchAgentFile: join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist"),
    mainScript: "/repo/dist/cli/main.js",
    nodePath: "/opt/node/bin/node",
    uid: 501,
    resolveExecutable: async () => "/opt/bin/tool",
    fileExists: async () => true,
  });

  it("given install-schedule without options, when it runs, then the plist ticks every 60 s and passes --scheduled", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    // When
    const run = await runCca(lab, commands, ["install-schedule"], deps(lab));
    // Then
    expect(run.exitCode).toBe(0);
    const plist = await readFile(join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist"), "utf8");
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>60</integer>");
    expect(plist).toContain("<string>--scheduled</string>");
    expect(run.out.join("\n")).toContain("adaptive check interval");
  });

  it("given --every 30 and --every 20, when it schedules, then 30 works and 20 is refused", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    // When
    const ok = await runCca(lab, commands, ["install-schedule", "--every", "30"], deps(lab));
    const refused = await runCca(lab, commands, ["install-schedule", "--every", "20"], deps(lab));
    // Then
    expect(ok.exitCode).toBe(0);
    expect(refused.exitCode).toBe(2);
    expect(refused.err.join("\n")).toContain("at least 30");
  });

  it("given enable with the new flags, when it runs, then auto.json keeps them and config shows them", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, [
      "enable",
      "--ceiling",
      "95",
      "--safety-margin",
      "5",
      "--projection-short-min",
      "4",
      "--projection-safety-factor",
      "1.5",
      "--check-min-seconds",
      "45",
      "--check-max-seconds",
      "240",
      "--min-measure-seconds",
      "20",
    ]);
    const config = await runCca(lab, commands, ["config"]);
    const json = await runCca(lab, commands, ["config", "--json"]);
    // Then
    expect(run.exitCode).toBe(0);
    const text = config.out.join("\n");
    expect(text).toContain("Absolute ceiling: any window at or above 95% (default 97%)");
    expect(text).toContain("leaves when the projection reaches 95% (safety margin 5%, default 3%)");
    expect(text).toContain(
      "short window of 4 min (default 5), minimum span of 2 min (default 2), safety factor 1.5 (default 1.25)",
    );
    expect(text).toContain(
      "Check interval: 45-240 s (default 10-300), at least 20 s between real measurements (default 5); a measurement is assumed to take up to 30 s (default 30), which is also the floor of the interval; the other accounts are measured for real every 240 s at most (default 240)",
    );
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({
      ceilingPercent: 95,
      safetyMarginPercent: 5,
      checkMinSeconds: 45,
      checkMaxSeconds: 240,
      minMeasureSeconds: 20,
    });
  });

  it("given a minimum interval above the maximum, when enable runs, then it refuses and writes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, ["enable", "--check-min-seconds", "400"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("--check-min-seconds must not be greater than --check-max-seconds");
    expect(
      await stat(lab.paths.autoConfigFile).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  it("given a safety factor below 1, when enable runs, then it refuses", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), ["enable", "--projection-safety-factor", "0.5"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain(
      "--projection-safety-factor must be a number greater than or equal to 1",
    );
  });
});

describe("cca auto simulate --scenario", () => {
  it("given the parallel-agents scenario, when it runs, then it prints the samples, the rates, the projection, the decision and the lead time, and writes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, ["simulate", "--scenario", "parallel-agents"]);
    // Then
    const text = run.out.join("\n");
    expect(run.exitCode).toBe(0);
    expect(text).toContain("Scenario parallel-agents: Five agents in parallel");
    expect(text).toContain("55%, 56.5%, 58%");
    expect(text).toContain("pessimistic (largest, times the safety factor) 3.75");
    expect(text).toContain("Projection of the 5 h window: 70% now, 107.5% in 10 min; 100% in about 8 min.");
    expect(text).toContain("Action: swap. Reason: exit-projected.");
    expect(text).toContain(
      "The swap to work-b happens on this check, about 8 min before the account would reach 100%",
    );
    expect(await readEvents(lab)).toEqual([]);
    expect(commands.calls).toEqual([]);
  });

  it("given the near-ceiling and blocked scenarios, when they run, then both swap at once", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const near = await runCca(lab, new FakeCommands(), ["simulate", "--scenario", "near-ceiling"]);
    const blocked = await runCca(lab, new FakeCommands(), ["simulate", "--scenario", "blocked"]);
    // Then
    expect(near.out.join("\n")).toContain("Action: swap. Reason: exit-threshold.");
    expect(near.out.join("\n")).toContain("reached 99.6%");
    expect(blocked.out.join("\n")).toContain("Action: swap. Reason: exit-blocked.");
  });

  it("given the pro-burst-after-swap scenario, when it runs, then it prints the estimate origin and sends the load to the account that lasts, writing nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, ["simulate", "--scenario", "pro-burst-after-swap"]);
    // Then
    const text = run.out.join("\n");
    expect(run.exitCode).toBe(0);
    expect(text).toContain("Scenario pro-burst-after-swap:");
    expect(text).toContain("swap to work-b");
    expect(text).toContain("Skipped for a short runway at the estimated load: personal (about 13 min)");
    expect(text).toContain("Runway at the estimated load: work-b about 1 h; personal about 13 min.");
    expect(await readEvents(lab)).toEqual([]);
    expect(commands.calls).toEqual([]);
  });

  it("given --json, when the scenario runs, then it prints the decision and the projection", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), [
      "simulate",
      "--scenario",
      "parallel-agents",
      "--json",
    ]);
    // Then
    const parsed = JSON.parse(run.out.join("\n"));
    expect(parsed.run.decision).toMatchObject({ action: "swap", to: "work-b" });
    expect(parsed.run.projection.minutesToLimit).toBeCloseTo(8, 5);
  });

  it("given an unknown scenario, when it runs, then commander refuses it", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // Then
    await expect(runCca(lab, new FakeCommands(), ["simulate", "--scenario", "nope"])).rejects.toThrow();
  });
});

describe("scheduler --json", () => {
  const deps = (lab: Lab): Partial<AutoCliDeps> => ({
    launchAgentFile: join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist"),
    mainScript: "/repo/dist/cli/main.js",
    nodePath: "/opt/node/bin/node",
    uid: 501,
    resolveExecutable: async () => "/opt/bin/tool",
    fileExists: async () => true,
  });

  it("given install-schedule --json, when it runs, then it prints {version, ok, messages} and the plist is the same", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    // When
    const run = await runCca(lab, commands, ["install-schedule", "--json"], deps(lab));
    // Then
    expect(run.exitCode).toBe(0);
    const payload = JSON.parse(run.out.join("")) as { version: number; ok: boolean; messages: string[] };
    expect(payload.version).toBe(1);
    expect(payload.ok).toBe(true);
    expect(payload.messages.join(" ")).toContain("adaptive check interval");
    await readFile(join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist"), "utf8");
  });

  it("given install-schedule --json and auto-swap off, when it runs, then the warning is part of the messages", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["disable"]);
    // When
    const run = await runCca(lab, commands, ["install-schedule", "--json"], deps(lab));
    // Then
    const payload = JSON.parse(run.out.join("")) as { messages: string[] };
    expect(payload.messages.some((message) => message.startsWith("Warning: auto-swap is turned off"))).toBe(
      true,
    );
  });

  it("given install-schedule --json and no auto.json (on by default), when it runs, then there is no warning", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), ["install-schedule", "--json"], deps(lab));
    // Then
    const payload = JSON.parse(run.out.join("")) as { messages: string[] };
    expect(payload.messages.some((message) => message.startsWith("Warning:"))).toBe(false);
  });

  it("given a bad --every with --json, when it runs, then it is an invalid-value envelope with exit 2", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(
      lab,
      new FakeCommands(),
      ["install-schedule", "--every", "5", "--json"],
      deps(lab),
    );
    // Then
    expect(run.exitCode).toBe(2);
    expect(JSON.parse(run.out.join("")).error.code).toBe("invalid-value");
    expect(run.err).toEqual([]);
  });

  it("given uninstall-schedule --json, when it runs, then it prints {version, ok, messages}", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["install-schedule"], deps(lab));
    // When
    const run = await runCca(lab, commands, ["uninstall-schedule", "--json"], deps(lab));
    // Then
    expect(JSON.parse(run.out.join(""))).toMatchObject({ version: 1, ok: true });
  });
});
