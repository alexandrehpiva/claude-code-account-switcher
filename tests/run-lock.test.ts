import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RunLock, type RunLockInfo, WaitResult } from "../src/auto/run-lock.js";
import { SwapRefusedError } from "../src/swap/errors.js";
import { claimLockFile, publishLockFile, SwapLock } from "../src/swap/lock.js";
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

/** Makes a file look old, as a lock left behind by a process that died long ago. */
async function ageFile(file: string): Promise<void> {
  const old = new Date(Date.now() - 60_000);
  await utimes(file, old, old);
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
    await ageFile(file);
    // When
    const handle = await lock.tryAcquire("scheduled");
    // Then
    expect(handle?.tookOverStale).toBe(true);
    expect(await lock.holder()).toMatchObject({ pid: process.pid });
  });

  it("given a fresh empty lock file, when another process tries, then it is busy and the file is untouched", async () => {
    // Given a file a writer has just created and not filled yet
    const { file, lock } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "");
    // When
    const handle = await lock.tryAcquire("scheduled");
    // Then
    expect(handle).toBeNull();
    expect(await readFile(file, "utf8")).toBe("");
    expect(await lock.holder()).toMatchObject({ holder: "unknown" });
  });

  it("given a lock file with an unexpected shape, when read, then it counts as stale", async () => {
    // Given
    const { file, lock } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, JSON.stringify({ hello: "world" }));
    await ageFile(file);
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

describe("claiming a lock file (shared by the run lock and the swap lock)", () => {
  const live = async () => "live" as const;
  const stale = async () => "stale" as const;

  it("given a lock judged live, when claiming, then it is busy and the file is untouched", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "fresh-token" });
    // When
    const claim = await claimLockFile(file, "{}", live);
    // Then
    expect(claim).toBe("busy");
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("fresh-token");
    expect(await readdir(join(file, ".."))).toEqual(["auto-run.lock"]);
  });

  it("given no file, when claiming, then it is claimed without asking for a verdict", async () => {
    // Given
    const { file } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    // When
    const claim = await claimLockFile(file, '{"a":1}', async () => {
      throw new Error("no verdict needed");
    });
    // Then
    expect(claim).toBe("claimed");
    expect(await readFile(file, "utf8")).toBe('{"a":1}');
  });

  it("given a lock judged stale, when claiming, then it is replaced and reported as a takeover, leaving no temporary files", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "stale-token" });
    // When
    const claim = await claimLockFile(file, '{"new":true}', stale);
    // Then
    expect(claim).toBe("took-over");
    expect(await readFile(file, "utf8")).toBe('{"new":true}');
    expect(await readdir(join(file, ".."))).toEqual(["auto-run.lock"]);
  });

  it("given another process holding the takeover gate, when claiming, then it gives up without touching the file", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "stale-token" });
    await mkdir(`${file}.takeover`);
    // When
    const claim = await claimLockFile(file, "{}", stale, 0);
    // Then
    expect(claim).toBe("busy");
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("stale-token");
  });

  it("given a takeover gate abandoned long ago, when claiming, then the gate is cleared and the takeover proceeds", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "stale-token" });
    await mkdir(`${file}.takeover`);
    const old = new Date(Date.now() - 60_000);
    await utimes(`${file}.takeover`, old, old);
    // When
    const claim = await claimLockFile(file, '{"new":true}', stale, 0);
    // Then
    expect(claim).toBe("took-over");
    expect(await readdir(join(file, ".."))).toEqual(["auto-run.lock"]);
  });

  it("given a gate held briefly by another process, when claiming, then it waits for the gate instead of giving up", async () => {
    // Given
    const { file } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    await mkdir(`${file}.takeover`);
    setTimeout(() => void rm(`${file}.takeover`, { recursive: true }), 40);
    // When
    const claim = await claimLockFile(file, "{}", live, 1000);
    // Then
    expect(claim).toBe("claimed");
  });

  it("given a lock that already exists, when publishing, then it is not overwritten", async () => {
    // Given
    const { file } = await fixture();
    await plant(file, { token: "first" });
    // When
    const created = await publishLockFile(file, "{}");
    // Then
    expect(created).toBe(false);
    expect((JSON.parse(await readFile(file, "utf8")) as RunLockInfo).token).toBe("first");
  });

  it("given a lock file that was empty a moment ago, when it is read while locks are being published, then it is never seen empty or partial", async () => {
    // Given many publishers and a reader that polls the file as fast as it can
    const { file } = await fixture();
    await mkdir(join(file, ".."), { recursive: true });
    let publishing = true;
    const seen: string[] = [];
    const reader = (async () => {
      while (publishing) {
        const text = await readFile(file, "utf8").catch(() => null);
        if (text !== null) seen.push(text);
      }
    })();
    // When
    for (let round = 0; round < 60; round += 1) {
      await claimLockFile(file, JSON.stringify({ round, padding: "x".repeat(2000) }), stale);
      await rm(file, { force: true });
    }
    publishing = false;
    await reader;
    // Then every read was a complete JSON document
    expect(seen.every((text) => JSON.parse(text).padding.length === 2000)).toBe(true);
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

describe("mutual exclusion under contention", () => {
  /** Many acquirers race; the critical section counts how many are inside at once. */
  async function race(
    acquire: () => Promise<{ release(): Promise<void> } | null>,
    contenders: number,
  ): Promise<{ maxInside: number; entered: number }> {
    let inside = 0;
    let maxInside = 0;
    let entered = 0;
    await Promise.all(
      Array.from({ length: contenders }, async () => {
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const handle = await acquire();
          if (handle === null) {
            await new Promise((resolve) => setTimeout(resolve, 1));
            continue;
          }
          inside += 1;
          maxInside = Math.max(maxInside, inside);
          entered += 1;
          await new Promise((resolve) => setTimeout(resolve, Math.random() * 3));
          inside -= 1;
          await handle.release();
          return;
        }
      }),
    );
    return { maxInside, entered };
  }

  it("given 40 concurrent run-lock acquirers on a free lock, when they all work, then there is never more than one holder and all get in", async () => {
    // Given
    const { lock } = await fixture();
    // When
    const result = await race(() => lock.tryAcquire("stress"), 40);
    // Then
    expect(result).toEqual({ maxInside: 1, entered: 40 });
  });

  it("given 40 concurrent run-lock acquirers on a stale lock, when they all race to take it over, then there is never more than one holder", async () => {
    // Given a lock whose process is dead
    const { file, lock } = await fixture((pid) => pid !== 4242);
    await plant(file, {});
    // When
    const result = await race(() => lock.tryAcquire("stress"), 40);
    // Then
    expect(result).toEqual({ maxInside: 1, entered: 40 });
  });

  it("given 40 concurrent swap-lock acquirers, when they all work, then there is never more than one holder", async () => {
    // Given
    const { file, clock } = await fixture();
    const swapLock = new SwapLock(`${file}.swap`, clock, STALE_MS);
    // When
    const result = await race(
      () =>
        swapLock.acquire().catch((error: unknown) => {
          if (error instanceof SwapRefusedError) return null;
          throw error;
        }),
      40,
    );
    // Then
    expect(result).toEqual({ maxInside: 1, entered: 40 });
  });

  it("given contenders racing on an expired swap lock, when they take it over, then exactly one holder is inside at a time", async () => {
    // Given an expired lock of a live pid (the age makes it stale)
    const { file, clock } = await fixture();
    const swapFile = `${file}.swap`;
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      swapFile,
      JSON.stringify({
        pid: process.pid,
        token: "old",
        acquiredAt: new Date(NOW.getTime() - 10 * STALE_MS).toISOString(),
      }),
    );
    const swapLock = new SwapLock(swapFile, clock, STALE_MS);
    // When
    const result = await race(
      () =>
        swapLock.acquire().catch((error: unknown) => {
          if (error instanceof SwapRefusedError) return null;
          throw error;
        }),
      40,
    );
    // Then
    expect(result).toEqual({ maxInside: 1, entered: 40 });
  });
});
