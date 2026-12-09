import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoConfig, AutoConfigStore } from "../src/auto/auto-config.js";
import { AutoStateStore, nextHarvestState } from "../src/auto/auto-state.js";
import { formatSimulation, type Simulation } from "../src/auto/simulate.js";
import {
  DestinationTier,
  type DestinationView,
  type HarvestState,
  UnattendedAction,
  type UnattendedDecision,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import { SWAP_MAX_ATTEMPTS, SWAP_RETRY_DELAY_MS } from "../src/auto/unattended-run.js";
import {
  HISTORY_MAX_SAMPLES_PER_ACCOUNT,
  HISTORY_RETENTION_MS,
  UsageHistoryStore,
} from "../src/auto/usage-history.js";
import type { UsageSample } from "../src/core/types.js";
import { formatInstant } from "../src/meter/time.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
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
import { type Lab, listFiles } from "./swap-helpers.js";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const MINUTE_MS = 60_000;

function sampleAt(accountId: string, minutesAgo: number, five = 10): UsageSample {
  return {
    accountId,
    measuredAt: new Date(NOW.getTime() - minutesAgo * MINUTE_MS).toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: "2026-12-09T15:00:00.000Z",
    weeklyPercent: 20,
    weeklyResetsAt: "2026-12-13T00:00:00.000Z",
    blocked: false,
  };
}

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function historyFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cca-history-"));
  temporaryDirs.push(dir);
  return join(dir, "home", "usage-history.json");
}

describe("short measurement history", () => {
  it("given a missing file, when it loads, then it returns empty", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    // When
    const loaded = await store.load();
    // Then
    expect(loaded.size).toBe(0);
  });

  it("given new measurements, when it records, then it returns them oldest to newest and the file is 0600", async () => {
    // Given
    const file = await historyFile();
    const store = new UsageHistoryStore(file);
    // When
    await store.record([sampleAt("a", 5, 30), sampleAt("a", 20, 10), sampleAt("b", 3)], NOW);
    // Then
    const loaded = await store.load();
    expect(loaded.get("a")?.map((sample) => sample.fiveHourPercent)).toEqual([10, 30]);
    expect(loaded.get("b")).toHaveLength(1);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("given the same account and the same measured time twice, when it records, then it keeps only one", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    await store.record([sampleAt("a", 5)], NOW);
    // When
    await store.record([sampleAt("a", 5), sampleAt("a", 2)], NOW);
    // Then
    expect((await store.load()).get("a")).toHaveLength(2);
  });

  it("given points older than 6 h, when it records, then it prunes the old ones and the accounts left empty", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    const staleMinutes = HISTORY_RETENTION_MS / MINUTE_MS + 1;
    await store.record(
      [sampleAt("a", staleMinutes), sampleAt("b", staleMinutes)],
      new Date(NOW.getTime() - 3_600_000),
    );
    // When
    await store.record([sampleAt("a", 1)], NOW);
    // Then
    const loaded = await store.load();
    expect(loaded.get("a")).toHaveLength(1);
    expect(loaded.has("b")).toBe(false);
  });

  it("given more than 100 measurements of an account, when it records, then it keeps the 100 newest", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    const many = Array.from({ length: HISTORY_MAX_SAMPLES_PER_ACCOUNT + 20 }, (_, index) =>
      sampleAt("a", 200 - index),
    );
    // When
    await store.record(many, NOW);
    // Then
    const kept = (await store.load()).get("a") ?? [];
    expect(kept).toHaveLength(HISTORY_MAX_SAMPLES_PER_ACCOUNT);
    expect(kept[kept.length - 1]?.measuredAt).toBe(
      sampleAt("a", 200 - (HISTORY_MAX_SAMPLES_PER_ACCOUNT + 19)).measuredAt,
    );
  });

  it("given a corrupted file, when it loads and records, then it treats it as empty and does not throw", async () => {
    // Given
    const file = await historyFile();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{this is not json");
    const store = new UsageHistoryStore(file);
    // When
    const loaded = await store.load();
    await store.record([sampleAt("a", 1)], NOW);
    // Then
    expect(loaded.size).toBe(0);
    expect((await store.load()).get("a")).toHaveLength(1);
  });
});

function rankingEntry(accountId: string, slackExpiresAt: Date | null): DestinationView {
  return {
    accountId,
    class: "work",
    worst: { percent: 40, window: WorstWindow.Week },
    slackPercent: 60,
    slackExpiresAt,
    tier: DestinationTier.Harvest,
  };
}

function decisionOf(patch: Partial<UnattendedDecision>): UnattendedDecision {
  return {
    action: UnattendedAction.Swap,
    reason: UnattendedReason.ExitThreshold,
    from: "a",
    to: "b",
    fromWorst: null,
    toWorst: null,
    message: "",
    excluded: [],
    rejected: [],
    comebackAt: null,
    comebackAccountId: null,
    situationKey: null,
    waitingAccountIds: [],
    plan: null,
    ranking: [],
    ...patch,
  };
}

const WEEK_RESET = new Date("2026-12-12T00:00:00.000Z");
const RUNNING_HARVEST: HarvestState = {
  harvestedAccountId: "b",
  returnToAccountId: "a",
  weekResetsAt: WEEK_RESET.toISOString(),
};

describe("harvest state", () => {
  it("given a completed harvest swap, when it computes the state, then it records the harvested account, the origin and the week reset", () => {
    // Given
    const decision = decisionOf({
      reason: UnattendedReason.HarvestExpiring,
      ranking: [rankingEntry("c", null), rankingEntry("b", WEEK_RESET)],
    });
    // When
    const next = nextHarvestState(null, decision, SwapOutcome.Committed, "b");
    // Then
    expect(next).toEqual(RUNNING_HARVEST);
  });

  it("given a harvest swap without the destination entry in the ranking or without an expiry, when it computes, then it does not open a harvest", () => {
    // Given
    const withoutEntry = decisionOf({ reason: UnattendedReason.HarvestExpiring, ranking: [] });
    const withoutExpiry = decisionOf({
      reason: UnattendedReason.HarvestExpiring,
      ranking: [rankingEntry("b", null)],
    });
    // When
    const first = nextHarvestState(null, withoutEntry, SwapOutcome.Committed, "b");
    const second = nextHarvestState(null, withoutExpiry, SwapOutcome.Committed, "b");
    // Then
    expect(first).toBeNull();
    expect(second).toBeNull();
  });

  it("given any other completed swap, when it computes, then it ends the harvest", () => {
    // Given
    const decision = decisionOf({ reason: UnattendedReason.HarvestReturn, to: "a", from: "b" });
    // When
    const next = nextHarvestState(RUNNING_HARVEST, decision, SwapOutcome.Committed, "a");
    // Then
    expect(next).toBeNull();
  });

  it("given a run without a swap, when the harvested account is still the active one, then it keeps it; when it is not, then it ends it", () => {
    // Given
    const keep = decisionOf({
      action: UnattendedAction.Keep,
      reason: UnattendedReason.StayNearReset,
      to: null,
    });
    // When
    const kept = nextHarvestState(RUNNING_HARVEST, keep, null, "b");
    const dropped = nextHarvestState(RUNNING_HARVEST, keep, null, "c");
    const refused = nextHarvestState(RUNNING_HARVEST, decisionOf({}), SwapOutcome.Refused, "b");
    // Then
    expect(kept).toEqual(RUNNING_HARVEST);
    expect(dropped).toBeNull();
    expect(refused).toEqual(RUNNING_HARVEST);
  });

  it("given no harvest, when the run does not swap, then it stays without a harvest", () => {
    // Given
    const keep = decisionOf({ action: UnattendedAction.Keep, to: null });
    // When
    const next = nextHarvestState(null, keep, null, "a");
    // Then
    expect(next).toBeNull();
  });

  it("given an old auto-state.json without the new fields, when it loads, then harvest and refusal are null", async () => {
    // Given
    const file = await historyFile();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ version: 1, lastSwapAt: null, noCandidateKey: "x", failureKey: null }),
    );
    // When
    const state = await new AutoStateStore(file).load();
    // Then
    expect(state).toMatchObject({ noCandidateKey: "x", harvest: null, refusal: null });
  });
});

describe("run: history and harvest written by the job", () => {
  it("given a run with --apply, when it measures, then it writes the history (0600); without --apply it does not", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 10);
    // When
    await runCca(lab, commands, ["--unattended"]);
    const missing = await stat(lab.paths.usageHistoryFile).then(
      () => false,
      () => true,
    );
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(missing).toBe(true);
    const saved = JSON.parse(await readFile(lab.paths.usageHistoryFile, "utf8")) as {
      entries: Record<string, unknown[]>;
    };
    expect(Object.keys(saved.entries).sort()).toEqual(["a", "b"]);
    expect((await stat(lab.paths.usageHistoryFile)).mode & 0o777).toBe(0o600);
  });

  it("given a recorded harvest of an account that is no longer active, when the run does not swap, then the harvest is ended", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 10);
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({
      ...(await store.load()),
      harvest: RUNNING_HARVEST,
    });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    expect((await store.load()).harvest).toBeNull();
  });
});

const RECENT_WRITE_AGE_MS = 5_000;
const OLD_WRITE_AGE_MS = 60_000;

/** Leaves the slot with a write from `ageMs` ago (relative to the lab clock) and the fake Keychain old. */
async function writeSlotAgo(lab: Lab, ageMs: number): Promise<void> {
  const at = new Date(lab.clock.now().getTime() - ageMs);
  await utimes(lab.slotJson, at, at);
  const old = new Date(lab.clock.now().getTime() - OLD_WRITE_AGE_MS);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), old, old);
  }
}

/**
 * `a` (active) over the threshold, `b` free. The classic few-attempts delivery is selected with
 * `swapPersistMinutes: 0` by default; the persistent delivery of urgent exits has its own tests.
 */
async function twoAccountsOverThreshold(
  config: Partial<AutoConfig> = { swapPersistMinutes: 0 },
): Promise<{ lab: Lab; commands: FakeCommands }> {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  const store = new AutoConfigStore(lab.paths.autoConfigFile);
  const current = await store.load();
  if (current !== null) await store.save({ ...current, ...config });
  await seedUsage(lab, "a", 95);
  await seedUsage(lab, "b", 10);
  return { lab, commands };
}

const REFUSE_ALL = ["--apply", "--unattended"];

describe("run: swap refused because of a recent slot write", () => {
  it("given the slot written a few seconds ago, when the swap is refused, then it waits and swaps in the same run", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(waits).toEqual([SWAP_RETRY_DELAY_MS]);
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps.map((event) => event.action)).toEqual(["refused", "committed"]);
    expect(commands.messages).toHaveLength(1);
    expect(run.out.join("\n")).toContain("attempt 1 of 4");
  });

  it("given the slot written to nonstop, when all attempts are refused, then it does not swap, does not write lastSwapAt and does not notify", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(waits).toEqual(Array.from({ length: SWAP_MAX_ATTEMPTS - 1 }, () => SWAP_RETRY_DELAY_MS));
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps).toHaveLength(SWAP_MAX_ATTEMPTS);
    expect(swaps.every((event) => event.action === "refused")).toBe(true);
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).toBeNull();
    expect(state.refusal).toEqual({ key: "a->b", rounds: 1, notified: false });
    expect(commands.messages).toEqual([]);
  });

  it("given consecutive fully refused runs, when the second one ends, then it notifies once and the third does not notify again", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    };
    const round = async (): Promise<void> => {
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
      await runCca(lab, commands, REFUSE_ALL, { sleep });
      lab.clock.advance(300_000);
    };
    // When
    await round();
    const afterFirst = [...commands.messages];
    await round();
    const afterSecond = [...commands.messages];
    await round();
    // Then
    expect(afterFirst).toEqual([]);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]).toContain("refused for safety in 2 consecutive runs");
    expect(afterSecond[0]).toContain("I keep trying on every run");
    expect(afterSecond[0]).toContain("cca swap-log");
    expect(commands.messages).toHaveLength(1);
    expect((await new AutoStateStore(lab.paths.autoStateFile).load()).refusal).toEqual({
      key: "a->b",
      rounds: 3,
      notified: true,
    });
  });

  it("given a recorded repeated refusal, when the swap finally happens, then the refusal record is cleared", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({ ...(await store.load()), refusal: { key: "a->b", rounds: 2, notified: true } });
    await writeSlotAgo(lab, OLD_WRITE_AGE_MS);
    // When
    await runCca(lab, commands, REFUSE_ALL);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect((await store.load()).refusal).toBeNull();
  });

  it("given a recorded refusal, when the next run does not decide to swap, then the refusal record is cleared", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await seedUsage(lab, "a", 10);
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({ ...(await store.load()), refusal: { key: "a->b", rounds: 1, notified: false } });
    // When
    await runCca(lab, commands, REFUSE_ALL);
    // Then
    expect((await store.load()).refusal).toBeNull();
    expect(await activeId(lab)).toBe("a");
  });

  it("given a refusal that is not a recent write, when the swap fails, then it does not repeat in the run", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("account b missing from the state");
    await store.save({
      ...state,
      accounts: { ...state.accounts, b: { ...entry, accountHash: "other-identity" } },
    });
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(waits).toEqual([]);
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps.map((event) => event.action)).toEqual(["refused"]);
    expect(run.out.join("\n")).toContain("disagree");
    expect(await activeId(lab)).toBe("a");
  });
});

/** Lists, with mtime and content, everything under the folder (to prove nothing changed). */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const info = await stat(full);
        result[full] = `${info.mtimeMs}:${(await readFile(full)).toString("base64")}`;
      }
    }
  }
  await walk(root);
  return result;
}

function cachedSample(lab: Lab, accountId: string, five: number, minutesAgo: number): UsageSample {
  const at = lab.clock.now().getTime();
  return {
    accountId,
    measuredAt: new Date(at - minutesAgo * MINUTE_MS).toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: new Date(at + 2 * 3_600_000).toISOString(),
    weeklyPercent: 30,
    weeklyResetsAt: new Date(at + 3 * 24 * 3_600_000).toISOString(),
    blocked: false,
  };
}

describe("cca auto simulate", () => {
  it("given a vault state with the active account above the threshold, when it simulates, then it shows the decision and changes no file", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([
      cachedSample(lab, "a", 95, 12),
      cachedSample(lab, "b", 10, 3),
    ]);
    const before = await snapshotTree(lab.root);
    const callsBefore = commands.calls.length;
    // When
    const text = await runCca(lab, commands, ["simulate"]);
    const json = await runCca(lab, commands, ["simulate", "--json"]);
    // Then
    const after = await snapshotTree(lab.root);
    expect(after).toEqual(before);
    expect(text.exitCode).toBe(0);
    const parsed = JSON.parse(json.out.join("\n")) as {
      version: number;
      simulated: boolean;
      decision: { message: string; from: string };
      measurements: { accountId: string; ageMinutes: number | null }[];
    };
    expect(parsed).toMatchObject({ version: 1, simulated: true, decision: { from: "a" } });
    expect(parsed.measurements).toEqual([
      expect.objectContaining({ accountId: "a", ageMinutes: 12 }),
      expect.objectContaining({ accountId: "b", ageMinutes: 3 }),
    ]);
    const lines = text.out.join("\n");
    expect(lines).toContain("Simulation: nothing was swapped.");
    expect(lines).toContain(parsed.decision.message);
    expect(lines).toContain("a 12 min");
    expect(
      commands.calls.slice(callsBefore).every((call) => call.command === "ps" || call.command === "lsof"),
    ).toBe(true);
    expect(commands.messages).toEqual([]);
    expect(await activeId(lab)).toBe("a");
  });

  it("given a decision with a plan, a ranking and excluded accounts, when it formats, then it shows the holding window, reset, headroom and expiry", () => {
    // Given
    const simulation: Simulation = {
      version: 1,
      simulated: true,
      at: NOW.toISOString(),
      configFound: true,
      views: [],
      measurements: [
        { accountId: "a", measuredAt: NOW.toISOString(), ageMinutes: 125 },
        { accountId: "b", measuredAt: null, ageMinutes: null },
      ],
      decision: decisionOf({
        message: "The active account (a) stays until close to the reset.",
        reason: UnattendedReason.StayNearReset,
        action: UnattendedAction.Keep,
        plan: {
          limitingWindow: WorstWindow.Week,
          resetAt: WEEK_RESET,
          nearReset: true,
          exitAtPercent: 98,
          projectedPercent: 93.4,
          projectionExceeds: false,
          ratePerMinute: null,
          minutesToLimit: null,
          ceilingPercent: 97,
        },
        ranking: [rankingEntry("b", WEEK_RESET)],
        excluded: [{ accountId: "c", reason: "no measurement" }],
      }),
    };
    // When
    const text = formatSimulation(simulation, "UTC").join("\n");
    // Then
    expect(text).toContain("Action: keep. Reason: stay-near-reset.");
    expect(text).toContain(
      `the window holding the active account is week; resets at ${formatInstant(WEEK_RESET, "UTC")} (near)`,
    );
    expect(text).toContain("Leaves at 98%. Projection: 93% at the horizon.");
    expect(text).toContain("1. b [work]: harvest");
    expect(text).toContain(`headroom 60%; expires at ${formatInstant(WEEK_RESET, "UTC")}`);
    expect(text).toContain("Excluded: c. no measurement");
    expect(text).toContain("a 2 h 5 min; b no measurement");
  });
});

describe("cca auto enable: smart-swap parameters", () => {
  it("given the new options, when it turns on, then it writes each value to auto.json and config shows them", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    await enable(lab, commands, [
      "--near-reset-5h-min",
      "30",
      "--near-reset-week-h",
      "6",
      "--near-reset-ceiling",
      "97",
      "--min-candidate-slack",
      "8",
      "--projection-horizon-min",
      "12",
      "--projection-lookback-min",
      "20",
      "--harvest-week-h",
      "10",
      "--harvest-min-slack",
      "7",
    ]);
    const config = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    const shown = await runCca(lab, commands, ["config"]);
    const shownJson = await runCca(lab, commands, ["config", "--json"]);
    // Then
    expect(config).toMatchObject({
      nearResetFiveHourMinutes: 30,
      nearResetWeekHours: 6,
      nearResetCeilingPercent: 97,
      minCandidateSlackPercent: 8,
      projectionHorizonMinutes: 12,
      projectionLookbackMinutes: 20,
      harvestWeekHours: 10,
      harvestMinSlackPercent: 7,
    });
    const text = shown.out.join("\n");
    expect(text).toContain("within 30 min (default 45)");
    expect(text).toContain("week within 6 h (default 12)");
    expect(text).toContain("stays until 97% (default 98%)");
    expect(text).toContain("Minimum headroom of a destination account: 8% (default 5%)");
    expect(text).toContain("horizon of 12 min (default 10), history of 20 min (default 30)");
    expect(text).toContain("within 10 h (default 12) with at least 7% leftover (default 5%)");
    expect(JSON.parse(shownJson.out.join("\n"))).toMatchObject({ harvestMinSlackPercent: 7 });
  });

  it("given the unknown-load floor option, when it turns on and the config is shown, then the floor is stored, validated and listed", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    await enable(lab, commands, ["--unknown-load-pp-min", "2.5"]);
    const shown = await runCca(lab, commands, ["config"]);
    const rejected = await runCca(lab, commands, [
      "enable",
      "--authorized-by",
      "test",
      "--unknown-load-pp-min",
      "-1",
    ]);
    // Then
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toMatchObject({
      unknownLoadPercentPerMinute: 2.5,
    });
    expect(shown.out.join("\n")).toContain("a floor of 2.5 points per minute (default 1; 0 = no floor)");
    expect(rejected.exitCode).toBe(2);
    expect(rejected.err.join("\n")).toContain(
      "--unknown-load-pp-min must be a number greater than or equal to 0",
    );
  });

  it("given a current value, when it turns on again without the option, then it keeps the current value", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands, ["--harvest-week-h", "9"]);
    // When
    await enable(lab, commands, ["--min-candidate-slack", "6"]);
    // Then
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toMatchObject({
      harvestWeekHours: 9,
      minCandidateSlackPercent: 6,
    });
  });

  it("given a value out of range or not a number, when it turns on, then it refuses with code 2 and writes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const above = await runCca(lab, commands, ["enable", "--near-reset-ceiling", "150"]);
    const negative = await runCca(lab, commands, ["enable", "--harvest-week-h", "-1"]);
    const text = await runCca(lab, commands, ["enable", "--min-candidate-slack", "a-lot"]);
    // Then
    expect(above.exitCode).toBe(2);
    expect(above.err.join("\n")).toContain("--near-reset-ceiling must be a number between 1 and 100");
    expect(negative.exitCode).toBe(2);
    expect(negative.err.join("\n")).toContain("--harvest-week-h must be a number greater than or equal to 0");
    expect(text.exitCode).toBe(2);
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toBeNull();
  });
});
