// Integrity of the auto-swap memory under concurrency and failure: no write from a stale snapshot, no
// "already notified" record for a message that never went out.
import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import { systemClock } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { at, HOUR, MIN, NOW_MS, sample } from "./auto-decision-support.js";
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
import { makeSandbox } from "./registry-support.js";
import { type Lab, listFiles } from "./swap-helpers.js";

async function writeCustomNotify(lab: Lab, command: string[]): Promise<void> {
  const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...raw, notify: { command } }), { mode: 0o600 });
}

describe("auto state: concurrent writers", () => {
  it("given several writers updating different fields at once, when they all finish, then every field is on disk", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const store = new AutoStateStore(join(sandbox.home, "auto-state.json"));
      // When
      await Promise.all([
        store.update({ lastSwapAt: "2026-12-09T10:00:00.000Z" }),
        store.update({ nextCheckAt: "2026-12-09T10:05:00.000Z" }),
        store.update({ lastMeasuredAt: "2026-12-09T10:01:00.000Z" }),
        store.update({ refusal: { key: "a->b", rounds: 1, notified: false } }),
        store.update({ failureKey: "a->b" }),
      ]);
      // Then
      expect(await store.load()).toMatchObject({
        lastSwapAt: "2026-12-09T10:00:00.000Z",
        nextCheckAt: "2026-12-09T10:05:00.000Z",
        lastMeasuredAt: "2026-12-09T10:01:00.000Z",
        refusal: { key: "a->b", rounds: 1, notified: false },
        failureKey: "a->b",
      });
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a patch that changes nothing, when it is applied, then the file is not rewritten", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "auto-state.json");
      const store = new AutoStateStore(file);
      await store.update({ failureKey: "x" });
      const before = await readFile(file, "utf8");
      // When
      const state = await store.update({ failureKey: "x" });
      // Then
      expect(state.failureKey).toBe("x");
      expect(await readFile(file, "utf8")).toBe(before);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given another process writing its measurement while a long swap delivery waits, when the swap commits, then that write survives", async () => {
    // Given: an urgent exit whose first attempt is refused (slot written 1 s ago), so the run sleeps before retrying
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    const recently = new Date(lab.clock.now().getTime() - 1000);
    await utimes(lab.slotJson, recently, recently);
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      await utimes(join(lab.paths.labKeychainDir, file), recently, recently);
    }
    let slept = 0;
    const marker = "2030-01-01T00:00:00.000Z";
    const other = new AutoStateStore(lab.paths.autoStateFile);
    const sleep = async (ms: number): Promise<void> => {
      slept += 1;
      lab.clock.advance(ms);
      // The limit hook of another Claude Code session measures and records meanwhile.
      await other.update({ lastMeasuredAt: marker, failureKey: "other-run" });
    };
    // When
    await runCca(lab, commands, ["--apply", "--unattended"], { sleep });
    // Then
    expect(slept).toBeGreaterThan(0);
    expect(await activeId(lab)).toBe("b");
    const state = await other.load();
    expect(state.lastSwapAt).not.toBeNull();
    expect(state.lastMeasuredAt).toBe(marker);
    expect(state.noCandidateKey).toBeNull();
  });
});

describe("usage history and cache: concurrent writers", () => {
  it("given two processes recording different measurements at once, when both finish, then the history holds both", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "usage-history.json");
      const reset = at(2 * HOUR);
      const now = new Date(NOW_MS);
      const first = sample("a", { five: 10, fiveReset: reset, measuredAt: at(-2 * MIN) });
      const second = sample("b", { five: 20, fiveReset: reset, measuredAt: at(-MIN) });
      // When
      await Promise.all([
        new UsageHistoryStore(file).record([first], now),
        new UsageHistoryStore(file).record([second], now),
      ]);
      // Then
      const history = await new UsageHistoryStore(file).load();
      expect([...history.keys()].sort()).toEqual(["a", "b"]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a slower process storing an older sample after a newer one, when read back, then the newer sample stays in the cache", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "usage-cache.json");
      const cache = new UsageCache(file, systemClock);
      const newer = sample("a", { five: 50, measuredAt: new Date().toISOString() });
      const older = sample("a", { five: 40, measuredAt: new Date(Date.now() - 60_000).toISOString() });
      // When
      await cache.store([newer]);
      await cache.store([older]);
      // Then
      expect((await cache.fresh()).get("a")?.fiveHourPercent).toBe(50);
    } finally {
      await sandbox.cleanup();
    }
  });
});

describe("notify-once keys are written only after a successful send", () => {
  async function blockedSetup() {
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await writeCustomNotify(lab, ["my-notifier", "--stdin"]);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 100);
    return { lab, commands };
  }

  it("given the no-candidate notification failing, when the situation repeats, then it is sent again, and once it is delivered it is not repeated", async () => {
    // Given
    const { lab, commands } = await blockedSetup();
    commands.failCustom = true;
    // When: the first run cannot send
    await runCca(lab, commands, UNATTENDED);
    const afterFailure = await new AutoStateStore(lab.paths.autoStateFile).load();
    // Then
    expect(afterFailure.noCandidateKey).toBeNull();
    // When: the program recovers; the next run sends, and the one after stays quiet
    commands.failCustom = false;
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    const afterSuccess = await new AutoStateStore(lab.paths.autoStateFile).load();
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(afterSuccess.noCandidateKey).not.toBeNull();
    const sends = commands.calls.filter((call) => call.command === "my-notifier");
    expect(sends).toHaveLength(2);
    const actions = (await readEvents(lab))
      .filter((event) => event.type === "auto.notify")
      .map((event) => event.action);
    expect(actions).toEqual(["failed", "sent"]);
  });

  it("given the deadline notification failing, when the next run hits the deadline again, then it is notified, and only then remembered", async () => {
    // Given: an urgent exit that never commits (the slot is written nonstop), with a failing custom notifier
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
    await writeFile(
      lab.paths.autoConfigFile,
      JSON.stringify({ ...raw, swapPersistMinutes: 1, notify: { command: ["my-notifier", "--stdin"] } }),
      { mode: 0o600 },
    );
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    const touch = async (): Promise<void> => {
      const written = new Date(lab.clock.now().getTime() - 500);
      await utimes(lab.slotJson, written, written);
      for (const file of await listFiles(lab.paths.labKeychainDir)) {
        await utimes(join(lab.paths.labKeychainDir, file), written, written);
      }
    };
    await touch();
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await touch();
    };
    const store = new AutoStateStore(lab.paths.autoStateFile);
    commands.failCustom = true;
    // When
    await runCca(lab, commands, ["--apply", "--unattended"], { sleep });
    // Then: the send failed, so the refusal is counted but not marked as notified
    expect((await store.load()).refusal).toMatchObject({ key: "a->b", rounds: 1, notified: false });
    // When: the program recovers
    commands.failCustom = false;
    await runCca(lab, commands, ["--apply", "--unattended"], { sleep });
    // Then
    expect((await store.load()).refusal).toMatchObject({ key: "a->b", rounds: 2, notified: true });
    expect(commands.calls.filter((call) => call.command === "my-notifier")).toHaveLength(2);
  });
});
