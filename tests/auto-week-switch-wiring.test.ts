// The switch "use the week that is about to expire" (auto-modes.json) reaches every place that decides: the router
// judge, the priority status, the simulation and the texts that describe what auto-swap does.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { autoSwapSummary } from "../src/app/settings.js";
import { AutoConfigStore, defaultAutoConfig } from "../src/auto/auto-config.js";
import { priorityStatus } from "../src/auto/priority-status.js";
import { PriorityPhase, PriorityStore } from "../src/auto/priority-store.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { registerAutoCommands } from "../src/cli/auto-commands.js";
import { Origin } from "../src/core/origin.js";
import type { UsageSample } from "../src/core/types.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { NotifyChannel } from "../src/notify/notifier.js";
import { ClaudeCapacityJudge } from "../src/router/claude-capacity.js";
import { AppDriver, approve } from "./app-support.js";
import { enable, FakeCommands, setup } from "./auto-unattended-support.js";
import { account, ForbiddenRunner, seedRegistry, seedSwapState } from "./integration-support.js";
import { FakeClock, makeSandbox, NOW } from "./registry-support.js";
import { FakeProcesses, seedUsageCache } from "./router-support.js";
import { createLab, KEYCHAIN_ACCOUNT, MutableClock } from "./swap-helpers.js";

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

describe("the week switch in the texts that describe auto-swap", () => {
  const BURN_SENTENCE = "use up an account whose week is about to reset";

  it("given the switch on, when the confirmation text is written, then it promises the burn; off, or with a window of 0, it does not", () => {
    // Given
    const config = { ...defaultAutoConfig(), burnExpiring: true };
    // When / Then
    expect(autoSwapSummary(config)).toContain(BURN_SENTENCE);
    expect(autoSwapSummary(config, true)).toContain(BURN_SENTENCE);
    expect(autoSwapSummary(config, false)).not.toContain(BURN_SENTENCE);
    expect(autoSwapSummary({ ...config, harvestWeekHours: 0 }, true)).not.toContain(BURN_SENTENCE);
  });

  it("given burnExpiring off, when the confirmation text is written, then it does not promise the burn whatever the switch says", () => {
    // Given
    const config = { ...defaultAutoConfig(), burnExpiring: false };
    // When / Then
    expect(autoSwapSummary(config, true)).not.toContain(BURN_SENTENCE);
  });

  async function confirmationOf(switchOff: boolean, args: string[]): Promise<string> {
    const lab = await createLab();
    try {
      if (switchOff) {
        await mkdir(lab.paths.home, { recursive: true });
        await writeFile(lab.paths.autoModesFile, SWITCH_OFF);
      }
      const driver = new AppDriver(approve);
      const program = new Command("cca").exitOverride();
      program.command("policy").description("stand-in for the registry's policy command");
      const deps = {
        env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
        io: driver.io,
        setExitCode: driver.setExitCode,
        keychainAccount: KEYCHAIN_ACCOUNT,
        clock: lab.clock,
        appInput: driver.input,
        appConfirmTimeoutMs: 60_000,
      } as const;
      registerAppCommands(program, deps);
      registerAutoCommands(program, deps);
      await program.parseAsync(args, { from: "user" });
      return String(driver.lines.find((line) => line.event === "confirm-required")?.summary);
    } finally {
      await lab.cleanup();
    }
  }

  it.each([
    ["auto enable", ["auto", "enable", "--events", "jsonl"]],
    ["settings set autoSwap", ["settings", "set", "autoSwap", "true", "--events", "jsonl"]],
  ])(
    "given the switch on or off, when the owner is asked through %s, then the burn is promised only with the switch on",
    async (_name, args) => {
      // Given / When
      const on = await confirmationOf(false, args);
      const off = await confirmationOf(true, args);
      // Then
      expect(on).toContain(BURN_SENTENCE);
      expect(off).not.toContain(BURN_SENTENCE);
      expect(off).toContain("swap your Claude Code account by itself");
    },
  );

  it("given the MCP setting tool, when it is described and called, then it does not promise a burn without the switch and shows the switch", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await enable(lab, new FakeCommands());
    await writeFile(lab.paths.autoModesFile, SWITCH_OFF);
    const tools = createCcaTools({
      paths: lab.paths,
      swapper: lab.swapper({ recentWriteWindowMs: 0 }),
      clock: new MutableClock(new Date("2026-12-07T12:00:00.000Z")),
      meterRunner: new ForbiddenRunner(),
      claudeCommand: "claude",
      timeZone: "UTC",
      configStore: new AutoConfigStore(lab.paths.autoConfigFile),
      notifier: { send: async () => NotifyChannel.WhatsApp },
      env: {},
    });
    const tool = tools.find((candidate) => candidate.name === "cca_setting");
    // When
    const result = await tool?.run({ setting: "burnExpiring" });
    // Then
    expect(tool?.description).toContain("only takes effect while the switch weekExpiryEnabled");
    expect(JSON.parse(result?.text ?? "{}")).toMatchObject({
      setting: "burnExpiring",
      value: true,
      weekExpiryEnabled: false,
    });
  });
});
