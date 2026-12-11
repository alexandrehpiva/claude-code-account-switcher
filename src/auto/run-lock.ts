import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClockPort } from "../core/types.js";
import {
  claimLockFile,
  isFreshFile,
  type LockVerdict,
  type ProcessAliveCheck,
  releaseLockFile,
  systemProcessAlive,
  UNREADABLE_LOCK_GRACE_MS,
} from "../swap/lock.js";

export type Sleep = (ms: number) => Promise<void>;

/** What a run-lock file records about its holder (no secret: a pid, a random token, a time and a label). */
export interface RunLockInfo {
  readonly pid: number;
  readonly token: string;
  readonly startedAt: string;
  /** Free label of who holds it (`scheduled`, `limit-hit`, ...), for diagnostics. */
  readonly holder: string;
}

export interface RunLockHandle {
  /** true when the lock belonged to a dead or expired holder and was taken over. */
  readonly tookOverStale: boolean;
  release(): Promise<void>;
}

export const WaitResult = {
  /** The holder finished (or died, or the lock expired): the file is gone or stale. */
  Released: "released",
  /** The wait ran out with the holder still working. */
  TimedOut: "timed-out",
} as const;
export type WaitResult = (typeof WaitResult)[keyof typeof WaitResult];

export interface RunLockOptions {
  readonly file: string;
  readonly clock: ClockPort;
  /** A lock older than this is expired even if its pid is alive (a stuck holder must not block forever). */
  readonly staleMs: number;
  readonly isAlive?: ProcessAliveCheck;
  /** An unreadable lock file is stale only when older than this (ms). Defaults to `UNREADABLE_LOCK_GRACE_MS`. */
  readonly unreadableGraceMs?: number;
}

export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const DEFAULT_POLL_MS = 250;

/**
 * Single-flight for the part of a run that delivers a swap, across processes (scheduled ticks, the limit hook).
 * One process holds the file while it tries to deliver the swap; the others do not try themselves: they wait for the
 * holder to finish (`waitForRelease`), look at the state again and only then, if the swap did not happen, take over.
 * The file is published atomically (temporary file, then `link`), so it never exists empty, and creation and takeover go through one gate; a dead pid or an old `startedAt` makes the lock stale and takeable.
 */
export class RunLock {
  private readonly isAlive: ProcessAliveCheck;

  constructor(private readonly options: RunLockOptions) {
    this.isAlive = options.isAlive ?? systemProcessAlive;
  }

  /** Takes the lock if it is free or stale; null when a live holder has it. Never waits. */
  async tryAcquire(holder: string): Promise<RunLockHandle | null> {
    const { file, clock } = this.options;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const info: RunLockInfo = {
      pid: process.pid,
      token: randomBytes(8).toString("hex"),
      startedAt: clock.now().toISOString(),
      holder,
    };
    const claim = await claimLockFile(file, JSON.stringify(info), () => this.judge());
    if (claim === "busy") return null;
    return { tookOverStale: claim === "took-over", release: () => this.releaseIf(info.token) };
  }

  /** Who holds the lock now; null when it is free or stale. */
  async holder(): Promise<RunLockInfo | null> {
    const info = await this.read();
    if (info === undefined) return null;
    if (info === "unreadable") {
      return (await this.unreadableIsFresh())
        ? { pid: -1, token: "", startedAt: "", holder: "unknown" }
        : null;
    }
    return this.isStale(info) ? null : info;
  }

  /**
   * Waits (polling, at most `maxWaitMs` of sleeping) until the lock is free or stale. It does not take it: the caller
   * re-reads the state first, because the holder may have done the work.
   */
  async waitForRelease(
    maxWaitMs: number,
    pollMs = DEFAULT_POLL_MS,
    sleep: Sleep = realSleep,
  ): Promise<{ readonly result: WaitResult; readonly waitedMs: number }> {
    let waited = 0;
    for (;;) {
      if ((await this.holder()) === null) return { result: WaitResult.Released, waitedMs: waited };
      if (waited >= maxWaitMs) return { result: WaitResult.TimedOut, waitedMs: waited };
      const step = Math.max(1, Math.min(pollMs, maxWaitMs - waited));
      await sleep(step);
      waited += step;
    }
  }

  /** The recorded holder; undefined when there is no file; `unreadable` when it cannot be understood. */
  private async read(): Promise<RunLockInfo | "unreadable" | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.options.file, "utf8")) as Partial<RunLockInfo>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.token === "string" &&
        typeof parsed.startedAt === "string"
      ) {
        return {
          pid: parsed.pid,
          token: parsed.token,
          startedAt: parsed.startedAt,
          holder: parsed.holder ?? "",
        };
      }
      return "unreadable";
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      return "unreadable"; // empty, cut short or corrupt
    }
  }

  private isStale(info: RunLockInfo): boolean {
    const age = this.options.clock.now().getTime() - Date.parse(info.startedAt);
    return info.pid < 1 || !this.isAlive(info.pid) || age > this.options.staleMs;
  }

  /** An unreadable file is stale only once it is older than the grace period (its writer may still be at work). */
  private async unreadableIsFresh(): Promise<boolean> {
    return isFreshFile(this.options.file, this.options.unreadableGraceMs ?? UNREADABLE_LOCK_GRACE_MS);
  }

  /** `stale` when the lock is gone, dead, expired, or unreadable and not fresh; else `live`. */
  private async judge(): Promise<LockVerdict> {
    const info = await this.read();
    if (info === undefined) return "stale";
    if (info === "unreadable") return (await this.unreadableIsFresh()) ? "live" : "stale";
    return this.isStale(info) ? "stale" : "live";
  }

  private async releaseIf(token: string): Promise<void> {
    await releaseLockFile(
      this.options.file,
      async () => {
        const info = await this.read();
        return info === undefined || info === "unreadable" ? undefined : info.token;
      },
      token,
    );
  }
}
