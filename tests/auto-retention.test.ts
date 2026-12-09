// Bounded retention: events.jsonl rotates by size, repeated `keep` decisions collapse, auto.log is trimmed.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { LOG_KEEP_BYTES, LOG_MAX_BYTES, trimLogFile } from "../src/auto/log-retention.js";
import { KEEP_EVENT_COLLAPSE_MS } from "../src/auto/unattended-run.js";
import { appendGuardEvent, type CcaEvent, EventLog, EventType } from "../src/integration/events.js";
import {
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { makeSandbox } from "./registry-support.js";

function event(index: number): CcaEvent {
  return {
    version: 1,
    at: "2026-12-09T12:00:00.000Z",
    type: EventType.AutoDecision,
    action: "keep",
    reason: "active-within-limit",
    from: "a",
    to: null,
    folder: "",
    thresholdPercent: 90,
    fiveHourPercent: null,
    blocked: false,
    applied: false,
    message: `event ${index} ${"x".repeat(100)}`,
  };
}

describe("events.jsonl rotation", () => {
  it("given events past the size cap, when more are appended, then the file rotates and only the newest rotated files are kept", async () => {
    // Given: a 1 KB cap and 3 rotated files
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "events.jsonl");
      const log = new EventLog(file, { maxBytes: 1024, keepRotated: 3 });
      // When
      for (let index = 0; index < 120; index += 1) await log.append(event(index));
      // Then
      const names = (await readdir(sandbox.home)).filter((name) => name.startsWith("events.jsonl")).sort();
      expect(names).toEqual(["events.jsonl", "events.jsonl.1", "events.jsonl.2", "events.jsonl.3"]);
      expect((await stat(file)).size).toBeLessThanOrEqual(1024 + 300);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      const newest = (await readFile(file, "utf8")).trim().split("\n").at(-1) ?? "";
      expect(JSON.parse(newest).message).toContain("event 119");
      const youngestRotated = (await readFile(`${file}.1`, "utf8")).trim().split("\n").at(-1) ?? "";
      const live = (await readFile(file, "utf8")).trim().split("\n")[0] ?? "";
      expect(Number(/event (\d+)/.exec(JSON.parse(youngestRotated).message)?.[1])).toBe(
        Number(/event (\d+)/.exec(JSON.parse(live).message)?.[1]) - 1,
      );
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given no rotated files are wanted, when the cap is passed, then the file is simply emptied", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "events.jsonl");
      const log = new EventLog(file, { maxBytes: 500, keepRotated: 0 });
      // When
      for (let index = 0; index < 20; index += 1) await log.append(event(index));
      // Then
      const names = (await readdir(sandbox.home)).filter((name) => name.startsWith("events.jsonl"));
      expect(names).toEqual(["events.jsonl"]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given guard events, when the cap is passed, then they rotate through the same rule", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "events.jsonl");
      // When
      for (let index = 0; index < 20; index += 1) {
        await appendGuardEvent(
          file,
          {
            version: 1,
            at: "2026-12-09T12:00:00.000Z",
            type: "guard.check",
            action: "ok",
            message: "m".repeat(100),
          },
          { maxBytes: 600, keepRotated: 2 },
        );
      }
      // Then
      const names = (await readdir(sandbox.home)).filter((name) => name.startsWith("events.jsonl")).sort();
      expect(names).toEqual(["events.jsonl", "events.jsonl.1", "events.jsonl.2"]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a concurrent burst of appends past the cap, when they finish, then no line is lost to a half-done rotation beyond the dropped files", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      const file = join(sandbox.home, "events.jsonl");
      const log = new EventLog(file, { maxBytes: 2000, keepRotated: 50 });
      // When
      await Promise.all(Array.from({ length: 80 }, (_, index) => log.append(event(index))));
      // Then: every file parses and the total is all 80 events (50 rotated files are enough to keep them all)
      let lines = 0;
      for (const name of await readdir(sandbox.home)) {
        if (!name.startsWith("events.jsonl") || name.endsWith(".lock")) continue;
        for (const line of (await readFile(join(sandbox.home, name), "utf8")).split("\n")) {
          if (line === "") continue;
          JSON.parse(line);
          lines += 1;
        }
      }
      expect(lines).toBe(80);
    } finally {
      await sandbox.cleanup();
    }
  });
});

describe("auto.log trimming", () => {
  it("given a log over the cap, when it is trimmed, then only the newest lines stay and the cut is at a line start", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      await mkdir(sandbox.home, { recursive: true });
      const file = join(sandbox.home, "auto.log");
      const lines = Array.from(
        { length: 200 },
        (_, index) => `line ${String(index).padStart(3, "0")} ${"y".repeat(40)}`,
      );
      await writeFile(file, `${lines.join("\n")}\n`);
      // When
      const trimmed = await trimLogFile(file, 2000, 1000);
      // Then
      expect(trimmed).toBe(true);
      const text = await readFile(file, "utf8");
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(1000);
      expect(text.startsWith("line ")).toBe(true);
      expect(text.trimEnd().endsWith(lines.at(-1) ?? "")).toBe(true);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a log under the cap, a missing log or a log with no line break, when trimmed, then nothing breaks", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      await mkdir(sandbox.home, { recursive: true });
      const small = join(sandbox.home, "small.log");
      await writeFile(small, "short\n");
      const solid = join(sandbox.home, "solid.log");
      await writeFile(solid, "z".repeat(3000));
      // Then
      expect(await trimLogFile(small, 100, 50)).toBe(false);
      expect(await readFile(small, "utf8")).toBe("short\n");
      expect(await trimLogFile(join(sandbox.home, "none.log"), 100, 50)).toBe(false);
      expect(await trimLogFile(solid, 1000, 500)).toBe(true);
      expect((await readFile(solid, "utf8")).length).toBe(500);
      expect(LOG_KEEP_BYTES).toBeLessThan(LOG_MAX_BYTES);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given an oversized auto.log, when a scheduled run starts, then the log is trimmed before the run", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 20);
    await seedUsage(lab, "b", 20);
    await writeFile(lab.paths.autoLogFile, `${"old log line\n".repeat(LOG_MAX_BYTES / 13 + 1000)}`);
    // When
    await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then
    expect((await stat(lab.paths.autoLogFile)).size).toBeLessThanOrEqual(LOG_KEEP_BYTES);
  });
});

describe("repeated keep decisions", () => {
  async function idleSetup() {
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 20);
    await seedUsage(lab, "b", 20);
    return { lab, commands };
  }
  const decisions = async (lab: Awaited<ReturnType<typeof idleSetup>>["lab"]) =>
    (await readEvents(lab)).filter((entry) => entry.type === "auto.decision");

  it("given the same keep decision on consecutive runs, when they run, then one event is written and the state still moves on", async () => {
    // Given
    const { lab, commands } = await idleSetup();
    const store = new AutoStateStore(lab.paths.autoStateFile);
    // When
    await runCca(lab, commands, UNATTENDED);
    const firstCheck = (await store.load()).nextCheckAt;
    lab.clock.advance(5 * 60_000);
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(5 * 60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await decisions(lab)).toHaveLength(1);
    expect((await store.load()).nextCheckAt).not.toBe(firstCheck);
  });

  it("given the same keep decision after the collapse window, when it runs, then a new event is written", async () => {
    // Given
    const { lab, commands } = await idleSetup();
    await runCca(lab, commands, UNATTENDED);
    // When
    lab.clock.advance(KEEP_EVENT_COLLAPSE_MS + 60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await decisions(lab)).toHaveLength(2);
  });

  it("given a keep followed by a different decision, when it runs, then the change is always written", async () => {
    // Given
    const { lab, commands } = await idleSetup();
    await runCca(lab, commands, UNATTENDED);
    // When: the active account fills up and the run swaps
    await seedUsage(lab, "a", 95);
    lab.clock.advance(6 * 60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    const actions = (await decisions(lab)).map((entry) => entry.action);
    expect(actions).toEqual(["keep", "swap"]);
  });

  it("given a run without apply, when the keep repeats, then every decision is still written (nothing is remembered)", async () => {
    // Given
    const { lab, commands } = await idleSetup();
    // When
    await runCca(lab, commands, ["--unattended"]);
    await runCca(lab, commands, ["--unattended"]);
    // Then
    expect(await decisions(lab)).toHaveLength(2);
  });
});
