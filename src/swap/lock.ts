import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClockPort } from "../core/types.js";
import { SwapRefusedError } from "./errors.js";

export type ProcessAliveCheck = (pid: number) => boolean;

export const systemProcessAlive: ProcessAliveCheck = (pid) => {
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

  async acquire(): Promise<LockHandle> {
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
      if (!(await this.isStale())) {
        throw new SwapRefusedError("another swap is in progress; try again when it finishes");
      }
      await rm(this.file, { force: true });
      tookOverStale = true;
    }
    throw new SwapRefusedError("could not acquire the swap lock; try again");
  }

  private async isStale(): Promise<boolean> {
    let existing: LockContent;
    try {
      existing = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
    } catch {
      return true; // lock unreadable or gone midway: it does not belong to anyone alive
    }
    const ageMs = this.clock.now().getTime() - new Date(existing.acquiredAt).getTime();
    return !this.isAlive(existing.pid) || ageMs > this.staleMs;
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
