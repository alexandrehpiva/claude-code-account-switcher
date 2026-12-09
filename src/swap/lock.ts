import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClockPort } from "../core/types.js";
import { DEFAULT_LOCK_POLL_MS } from "./constants.js";
import { SwapRefusalCode, SwapRefusedError } from "./errors.js";

export type ProcessAliveCheck = (pid: number) => boolean;

export const systemProcessAlive: ProcessAliveCheck = (pid) => {
  if (!Number.isInteger(pid) || pid < 1) {
    return false; // process.kill(0, 0) and negative pids signal a whole process group
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

interface LockContent {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: string;
}

export interface LockHandle {
  /** true when the lock belonged to a dead or expired holder and was taken over. */
  readonly tookOverStale: boolean;
  release(): Promise<void>;
}

/** Optional bounded queue for `SwapLock.acquire`: with no `waitMs` the lock is tried once and refused when busy. */
export interface LockWait {
  /** Longest total time (ms) spent sleeping between attempts. 0 or absent = do not wait. */
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** Tests only: replaces the real wait. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/** A takeover gate older than this was left by a process that died mid-claim. */
const TAKEOVER_GATE_STALE_MS = 10_000;
/** How long a claim waits for another process that is inside the gate (a few milliseconds of work) before giving up. */
export const LOCK_GATE_WAIT_MS = 300;
/**
 * A lock file that cannot be read (empty, cut short, not JSON) is only treated as stale once its modification time is
 * older than this. Files are published atomically, so a fresh unreadable one is not a normal state, but a reader must
 * never judge a lock that is being created by someone else as abandoned.
 */
export const UNREADABLE_LOCK_GRACE_MS = 5000;

export type LockClaim = "claimed" | "took-over" | "busy";
/** What the caller concluded from the lock that is in the way. */
export type LockVerdict = "live" | "stale";

/**
 * Publishes a lock file atomically: the content is written to a private temporary file and hard-linked into place.
 * `link` fails with EEXIST when the lock exists, like `O_EXCL`, but the lock file never exists empty or half
 * written, so a reader cannot take a lock that is still being created for an abandoned one.
 * Returns true when this call created the lock.
 */
export async function publishLockFile(file: string, content: string): Promise<boolean> {
  const temporary = `${file}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(temporary, content, { mode: 0o600 });
  try {
    await link(temporary, file);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code === "EEXIST") return false;
    throw error;
  } finally {
    await rm(temporary, { force: true });
  }
}

/**
 * Creates or takes over a lock file. Every creation and every takeover goes through the same atomic gate
 * (`<file>.takeover`, a directory), so nobody can create a lock while another process is removing a stale one: a
 * live lock is never deleted by a taker and two holders cannot exist at once. Inside the gate the lock is published
 * atomically; when one is in the way, `judge` decides whether it is `live` (the claim is `busy`) or `stale` (it is
 * removed and the lock is published in its place). A claim that cannot enter the gate in `gateWaitMs` is `busy`.
 */
export async function claimLockFile(
  file: string,
  content: string,
  judge: () => Promise<LockVerdict>,
  gateWaitMs: number = LOCK_GATE_WAIT_MS,
): Promise<LockClaim> {
  const gate = `${file}.takeover`;
  if (!(await takeGate(gate, gateWaitMs))) return "busy";
  try {
    if (await publishLockFile(file, content)) return "claimed";
    if ((await judge()) === "live") return "busy";
    await rm(file, { force: true });
    return (await publishLockFile(file, content)) ? "took-over" : "busy";
  } finally {
    await rmdir(gate).catch(() => undefined);
  }
}

/** Removes the lock only if it still carries `token`; under the gate, so it cannot remove a lock taken over meanwhile. */
export async function releaseLockFile(
  file: string,
  tokenOf: () => Promise<string | undefined>,
  token: string,
  gateWaitMs: number = LOCK_GATE_WAIT_MS,
): Promise<void> {
  const gate = `${file}.takeover`;
  const gated = await takeGate(gate, gateWaitMs);
  try {
    if ((await tokenOf()) === token) await rm(file, { force: true });
  } finally {
    if (gated) await rmdir(gate).catch(() => undefined);
  }
}

/** True when the file is unreadable and young enough that its writer may still be at work. */
export async function isFreshFile(file: string, graceMs: number): Promise<boolean> {
  const modified = await stat(file).then(
    (info) => info.mtimeMs,
    () => null,
  );
  return modified !== null && Date.now() - modified < graceMs;
}

async function takeGate(gate: string, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await mkdir(gate);
      return true;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    const born = await stat(gate).then(
      (info) => info.mtimeMs,
      () => null,
    );
    if (born !== null && Date.now() - born >= TAKEOVER_GATE_STALE_MS) {
      await rmdir(gate).catch(() => undefined); // abandoned gate: clear it and try again
      continue;
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * cca's exclusive lock (step 1). It is cca's OWN lock: the path of the Claude Code CLI's refresh lock is unknown,
 * so there is no mutual exclusion with it. This is a known residual risk.
 */
export class SwapLock {
  constructor(
    private readonly file: string,
    private readonly clock: ClockPort,
    private readonly staleMs: number,
    private readonly isAlive: ProcessAliveCheck = systemProcessAlive,
    private readonly unreadableGraceMs: number = UNREADABLE_LOCK_GRACE_MS,
  ) {}

  /** Takes the lock; with `wait.waitMs` it queues (polling) until the holder finishes or the wait runs out. */
  async acquire(wait: LockWait = {}): Promise<LockHandle> {
    const budget = wait.waitMs ?? 0;
    const pollMs = Math.max(1, wait.pollMs ?? DEFAULT_LOCK_POLL_MS);
    const sleep = wait.sleep ?? realSleep;
    let waited = 0;
    for (;;) {
      try {
        return await this.tryAcquire();
      } catch (error) {
        const busy = error instanceof SwapRefusedError && error.code === SwapRefusalCode.LockBusy;
        if (!busy || waited >= budget) {
          throw error;
        }
      }
      const step = Math.min(pollMs, budget - waited);
      await sleep(step);
      waited += step;
    }
  }

  private async tryAcquire(): Promise<LockHandle> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const content: LockContent = {
      pid: process.pid,
      token: randomBytes(8).toString("hex"),
      acquiredAt: this.clock.now().toISOString(),
    };
    const claim = await claimLockFile(this.file, JSON.stringify(content), () => this.judge());
    if (claim === "busy") {
      throw new SwapRefusedError(
        "another swap is in progress; try again when it finishes",
        SwapRefusalCode.LockBusy,
      );
    }
    return { tookOverStale: claim === "took-over", release: () => this.releaseIf(content.token) };
  }

  /** `stale` when the lock is gone, its process is dead, it expired, or it is unreadable and not fresh; else `live`. */
  private async judge(): Promise<LockVerdict> {
    let existing: LockContent;
    try {
      existing = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return "stale"; // released meanwhile
      return (await isFreshFile(this.file, this.unreadableGraceMs)) ? "live" : "stale";
    }
    const ageMs = this.clock.now().getTime() - new Date(existing.acquiredAt).getTime();
    return !(existing.pid >= 1) || !this.isAlive(existing.pid) || ageMs > this.staleMs ? "stale" : "live";
  }

  private async releaseIf(token: string): Promise<void> {
    await releaseLockFile(
      this.file,
      async () => {
        try {
          return (JSON.parse(await readFile(this.file, "utf8")) as LockContent).token;
        } catch {
          return undefined;
        }
      },
      token,
    );
  }
}
