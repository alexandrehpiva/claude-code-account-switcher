import { randomBytes } from "node:crypto";
import { link, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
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

/** A takeover gate older than this was left by a process that died mid-takeover. */
const TAKEOVER_GATE_STALE_MS = 10_000;

/**
 * Removes a lock file that was judged stale (`staleToken` is the token it carried, `""` for an unreadable one) so that a
 * fresh one can be created. Takeovers are serialised by an atomic gate (`<file>.takeover`, a directory): only the
 * process holding the gate removes anything, so two takers can no longer delete each other's fresh lock. The file
 * is moved aside atomically and its token compared with the judged one; if it is not the stale one (its owner
 * released and a live process created a new lock in between), it is linked back and the takeover is given up.
 * Returns true when the file is gone and the caller may try the atomic create; false when another process
 * is taking over or the lock turned out to be live (the caller treats it as busy).
 */
export async function removeStaleLock(file: string, staleToken: string): Promise<boolean> {
  const gate = `${file}.takeover`;
  if (!(await takeGate(gate))) return false;
  try {
    const aside = `${file}.stale-${randomBytes(6).toString("hex")}`;
    try {
      await rename(file, aside);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return true; // already gone: free to create
      throw error;
    }
    let moved: string | undefined;
    try {
      moved = (JSON.parse(await readFile(aside, "utf8")) as { token?: string }).token;
    } catch {
      moved = undefined; // unreadable: it was corrupt, stale by definition
    }
    if (moved !== undefined && moved !== staleToken) {
      await link(aside, file).catch(() => undefined); // fails instead of overwriting a lock created meanwhile
      await rm(aside, { force: true });
      return false;
    }
    await rm(aside, { force: true });
    return true;
  } finally {
    await rmdir(gate).catch(() => undefined);
  }
}

async function takeGate(gate: string): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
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
    if (born !== null && Date.now() - born < TAKEOVER_GATE_STALE_MS) return false;
    await rmdir(gate).catch(() => undefined); // abandoned gate: clear it and try once more
  }
  return false;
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
    let tookOverStale = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await writeFile(this.file, JSON.stringify(content), { flag: "wx", mode: 0o600 });
        return { tookOverStale, release: () => this.releaseIf(content.token) };
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") {
          throw error;
        }
      }
      const stale = await this.staleToken();
      if (stale === null) {
        throw new SwapRefusedError(
          "another swap is in progress; try again when it finishes",
          SwapRefusalCode.LockBusy,
        );
      }
      if (!(await removeStaleLock(this.file, stale))) {
        throw new SwapRefusedError(
          "another swap is in progress; try again when it finishes",
          SwapRefusalCode.LockBusy,
        );
      }
      tookOverStale = true;
    }
    throw new SwapRefusedError("could not acquire the swap lock; try again", SwapRefusalCode.LockBusy);
  }

  /** Token of the lock when it is stale (`""` for an unreadable one); null when a live holder has it. */
  private async staleToken(): Promise<string | null> {
    let existing: LockContent;
    try {
      existing = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
    } catch {
      return ""; // lock unreadable or gone midway: it does not belong to anyone alive
    }
    const ageMs = this.clock.now().getTime() - new Date(existing.acquiredAt).getTime();
    return !(existing.pid >= 1) || !this.isAlive(existing.pid) || ageMs > this.staleMs
      ? existing.token
      : null;
  }

  private async releaseIf(token: string): Promise<void> {
    try {
      const current = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
      if (current.token !== token) {
        return; // another swap already took over the expired lock; do not remove theirs
      }
    } catch {
      return;
    }
    await rm(this.file, { force: true });
  }
}
