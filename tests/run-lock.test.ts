import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunLock, type RunLockInfo, WaitResult } from "../src/auto/run-lock.js";
import { removeStaleLock } from "../src/swap/lock.js";
import { MutableClock } from "./swap-helpers.js";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const STALE_MS = 7 * 60_000;
const DEAD_PID = 4_000_000;

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function fixture(aliveFor: (pid: number) => boolean = () => true) {
  const root = await mkdtemp(join(tmpdir(), "cca-runlock-"));
  temporaryDirs.push(root);
  const file = join(root, "home", "auto-run.lock");
  const clock = new MutableClock(NOW);
  const lock = new RunLock({ file, clock, staleMs: STALE_MS, isAlive: aliveFor });
  return { root, file, clock, lock };
}

async function plant(file: string, info: Partial<RunLockInfo>): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      pid: 4242,
      token: "planted-token",
      startedAt: NOW.toISOString(),
      holder: "scheduled",
      ...info,
    }),
  );
}

describe("run lock: acquisition", () => {
  it("given no lock file, when acquired, then the file records pid, token, start time and holder, and release removes it", async () => {
    // Given
    const { file, lock } = await fixture();
    // When
    const handle = await lock.tryAcquire("scheduled");
    // Then
    expect(handle).not.toBeNull();
    const info = JSON.parse(await readFile(file, "utf8")) as RunLockInfo;
    expect(info).toMatchObject({ pid: process.pid, startedAt: NOW.toISOString(), holder: "scheduled" });
    expect(info.token).toMatch(/^[0-9a-f]{16}$/);
    await handle?.release();
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given a live holder, when another tries, then it gets null and the file is untouched", async () => {
    // Given
    const { file, lock } = await fixture();
    await plant(file, {});
    // When
    const second = await lock.tryAcquire("limit-hit");
    // Then
    expect(second).toBeNull();
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("planted-token");
    expect(await lock.holder()).toMatchObject({ pid: 4242, holder: "scheduled" });
  });

  it("given a holder whose process is dead, when another tries, then it takes over and reports it", async () => {
    // Given
    const { file, lock } = await fixture((pid) => pid !== 4242);
    await plant(file, {});
    // When
    const handle = await lock.tryAcquire("limit-hit");
    // Then
    expect(handle?.tookOverStale).toBe(true);
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).holder).toBe("limit-hit");
    expect(await readdir(join(file, ".."))).toEqual(["auto-run.lock"]);
  });

  it("given a live but expired holder (stuck), when another tries after the stale time, then it takes over", async () => {
    // Given
    const { file, lock, clock } = await fixture();
    await plant(file, {});
    clock.advance(STALE_MS + 1);
    // When
    const handle = await lock.tryAcquire("scheduled");
    // Then
    expect(handle?.tookOverStale).toBe(true);
  });

  it("given a corrupt lock file, when acquired, then it counts as stale and is replaced", async () => {
    // Given
    const { file, lock } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{not json");
    // When
    const handle = await lock.tryAcquire("scheduled");
    // Then
    expect(handle?.tookOverStale).toBe(true);
    expect(await lock.holder()).toMatchObject({ pid: process.pid });
  });

  it("given a lock file with an unexpected shape, when read, then it counts as stale", async () => {
    // Given
    const { file, lock } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ hello: "world" }));
    // When / Then
    expect(await lock.holder()).toBeNull();
  });

  it("given the lock taken over by another process, when the old holder releases, then the new lock stays", async () => {
    // Given
    const { file, lock } = await fixture();
    const first = await lock.tryAcquire("scheduled");
    await rm(file);
    await plant(file, { token: "new-owner" });
    // When
    await first?.release();
    // Then
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("new-owner");
  });
});

describe("stale takeover (shared by the run lock and the swap lock)", () => {
  it("given a lock whose token is not the stale one judged, when removing, then it is put back and the takeover is given up", async () => {
    // Given a live lock that replaced the stale one between the judgement and the removal
    const { file } = await fixture();
    await plant(file, { token: "fresh-token" });
    // When
    const removed = await removeStaleLock(file, "stale-token");
    // Then
    expect(removed).toBe(false);
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("fresh-token");
    expect(await readdir(join(file, ".."))).toEqual(["auto-run.lock"]);
  });

  it("given the file already gone, when removing, then it reports free to create", async () => {
    // Given
    const { file } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    // When / Then
    expect(await removeStaleLock(file, "stale-token")).toBe(true);
  });

  it("given another process holding the takeover gate, when removing, then it gives up without touching the file", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "stale-token" });
    await mkdir(`${file}.takeover`);
    // When
    const removed = await removeStaleLock(file, "stale-token");
    // Then
    expect(removed).toBe(false);
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("stale-token");
  });

  it("given a takeover gate abandoned long ago, when removing, then the gate is cleared and the takeover proceeds", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "stale-token" });
    await mkdir(`${file}.takeover`);
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.takeover`, old, old);
    // When
    const removed = await removeStaleLock(file, "stale-token");
    // Then
    expect(removed).toBe(true);
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(join(file, ".."))).toEqual([]);
  });
});

describe("run lock: waiting for the holder", () => {
  it("given a free lock, when waiting, then it returns released at once without sleeping", async () => {
    // Given
    const { lock } = await fixture();
    const sleeps: number[] = [];
    // When
    const result = await lock.waitForRelease(10_000, 250, async (ms) => void sleeps.push(ms));
    // Then
    expect(result).toEqual({ result: WaitResult.Released, waitedMs: 0 });
    expect(sleeps).toEqual([]);
  });

  it("given a holder that finishes after a while, when waiting, then it polls and returns released", async () => {
    // Given
    const { file, lock } = await fixture();
    await plant(file, {});
    const sleeps: number[] = [];
    // When
    const result = await lock.waitForRelease(10_000, 250, async (ms) => {
      sleeps.push(ms);
      if (sleeps.length === 3) await rm(file);
    });
    // Then
    expect(result).toEqual({ result: WaitResult.Released, waitedMs: 750 });
    expect(sleeps).toEqual([250, 250, 250]);
  });

  it("given a holder that never finishes, when the wait runs out, then it times out having slept at most the budget", async () => {
    // Given
    const { file, lock } = await fixture();
    await plant(file, {});
    const sleeps: number[] = [];
    // When
    const result = await lock.waitForRelease(600, 250, async (ms) => void sleeps.push(ms));
    // Then
    expect(result).toEqual({ result: WaitResult.TimedOut, waitedMs: 600 });
    expect(sleeps).toEqual([250, 250, 100]);
  });

  it("given the default poll and the real sleep, when the holder is gone, then it returns released", async () => {
    // Given
    const { lock } = await fixture();
    // When / Then
    expect(await lock.waitForRelease(0)).toEqual({ result: WaitResult.Released, waitedMs: 0 });
  });
});

describe("run lock: concurrency", () => {
  it("given 30 real parallel callers, when all try to acquire, then exactly one wins", async () => {
    // Given
    const { file, clock } = await fixture();
    const locks = Array.from({ length: 30 }, () => new RunLock({ file, clock, staleMs: STALE_MS }));
    // When
    const handles = await Promise.all(locks.map((lock, index) => lock.tryAcquire(`caller-${index}`)));
    // Then
    expect(handles.filter((handle) => handle !== null)).toHaveLength(1);
  });

  it("given 20 parallel callers over a stale lock, when all try to take over, then at most one wins and the file belongs to it", async () => {
    // Given
    const { file, clock } = await fixture();
    await plant(file, { pid: DEAD_PID, token: "dead-token" });
    const locks = Array.from({ length: 20 }, () => new RunLock({ file, clock, staleMs: STALE_MS }));
    // When
    const handles = await Promise.all(locks.map((lock, index) => lock.tryAcquire(`caller-${index}`)));
    // Then
    const winners = handles.flatMap((handle, index) => (handle === null ? [] : [index]));
    expect(winners).toHaveLength(1);
    const onDisk = JSON.parse(await readFile(file, "utf8")) as RunLockInfo;
    expect(onDisk.holder).toBe(`caller-${winners[0]}`);
  });
});
