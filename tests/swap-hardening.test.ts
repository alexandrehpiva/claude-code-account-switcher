import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapRefusalCode } from "../src/swap/errors.js";
import { JournalStore } from "../src/swap/journal.js";
import { SwapLock, systemProcessAlive } from "../src/swap/lock.js";
import { createLabWithAAndB, type FictionalAccount, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (labs.length > 0) await labs.pop()?.cleanup();
});

async function labAB(): Promise<Lab> {
  const lab = await createLabWithAAndB();
  labs.push(lab);
  return lab;
}

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) throw new Error("fictitious account does not exist");
  return found;
}

describe("swap lock: invalid pids are never alive", () => {
  it("given pids 0 and negative, when checked, then they are not alive (they would signal a process group)", () => {
    expect(systemProcessAlive(0)).toBe(false);
    expect(systemProcessAlive(-1)).toBe(false);
    expect(systemProcessAlive(1.5)).toBe(false);
  });

  it("given a fresh lock file that records pid 0, when a swap lock is acquired, then it is taken over as stale", async () => {
    // Given
    const lab = await labAB();
    const file = join(lab.paths.home, "swap.lock");
    await mkdir(lab.paths.home, { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ pid: 0, token: "planted", acquiredAt: lab.clock.now().toISOString() }),
    );
    // When (the default liveness check, as in production)
    const handle = await new SwapLock(file, lab.clock, 600_000).acquire();
    // Then
    expect(handle.tookOverStale).toBe(true);
    await handle.release();
  });
});

describe("swap engine: the recent-write guard and a modification time in the future", () => {
  it("given a slot whose modification time is in the future, when a swap runs, then the guard treats it as a recent write", async () => {
    // Given the clock is 1 h behind the slot's write time
    const lab = await labAB();
    await lab.renewSlot(account(lab, "a"), 2);
    lab.clock.set(new Date(Date.now() - 3_600_000));
    // When
    const report = await lab.swapper({ recentWriteWindowMs: 10_000 }).swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.RecentSlotWrite);
    expect(report.messages[0]).toContain("future");
  });

  it("given a future-dated slot, when an urgent swap runs, then it is refused too", async () => {
    // Given
    const lab = await labAB();
    await lab.renewSlot(account(lab, "a"), 2);
    lab.clock.set(new Date(Date.now() - 60_000));
    // When
    const report = await lab.swapper({ recentWriteWindowMs: 10_000 }).swap("b", { urgent: true });
    // Then
    expect(report.refusalCode).toBe(SwapRefusalCode.RecentSlotWrite);
  });
});

describe("swap engine: backup pruning after the commit is best effort", () => {
  it("given the journal listing failing after the state was saved, when the swap commits, then the swap stays committed with a warning", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper();
    vi.spyOn(JournalStore.prototype, "list").mockRejectedValue(new Error("disk hiccup"));
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect((await swapper.loadState()).activeAccountId).toBe("b");
    expect(report.messages.join(" ")).toContain("could not prune old backups");
    expect(report.messages.join(" ")).toContain("disk hiccup");
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
  });

  it("given a failure to save the new state, when the swap commits, then it is still rolled back", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper();
    const state = (swapper as unknown as { stateStore: { save: (value: unknown) => Promise<void> } })
      .stateStore;
    vi.spyOn(state, "save").mockRejectedValueOnce(new Error("cannot save"));
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });
});
