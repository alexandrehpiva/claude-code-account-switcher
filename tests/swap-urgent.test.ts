import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome, SwapStep } from "../src/swap/constants.js";
import { decodeBackupEnvelope } from "../src/swap/envelope.js";
import { SwapRefusalCode } from "../src/swap/errors.js";
import { SwapLock } from "../src/swap/lock.js";
import { backupService } from "../src/swap/vault.js";
import { createLabWithAAndB, type FictionalAccount, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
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

/** The slot was (re)written by "Claude Code" `ageMs` ago, as seen by the injected clock. */
async function slotWrittenAgo(lab: Lab, ageMs: number): Promise<void> {
  await lab.renewSlot(account(lab, "a"), 2);
  lab.clock.set(new Date(Date.now() + ageMs));
}

const STRICT = { recentWriteWindowMs: 10_000 };

describe("swap engine: recent-write window of an urgent swap", () => {
  it("given a slot written 5 s ago, when a non-urgent swap runs, then the strict window refuses it", async () => {
    // Given
    const lab = await labAB();
    await slotWrittenAgo(lab, 5000);
    // When
    const report = await lab.swapper(STRICT).swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.RecentSlotWrite);
  });

  it("given a slot written 5 s ago, when an urgent swap runs, then the short window lets it commit", async () => {
    // Given
    const lab = await labAB();
    await slotWrittenAgo(lab, 5000);
    // When
    const report = await lab.swapper(STRICT).swap("b", { urgent: true });
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
  });

  it("given a slot written 1 s ago, when an urgent swap runs, then even the short window (2 s) refuses it, naming the window", async () => {
    // Given
    const lab = await labAB();
    await slotWrittenAgo(lab, 1000);
    // When
    const report = await lab.swapper(STRICT).swap("b", { urgent: true });
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.RecentSlotWrite);
    expect(report.messages[0]).toContain("window of 2 s");
  });

  it("given a configured urgent window of 500 ms, when an urgent swap runs on a slot written 1 s ago, then it commits", async () => {
    // Given
    const lab = await labAB();
    await slotWrittenAgo(lab, 1000);
    // When
    const report = await lab
      .swapper({ ...STRICT, urgentRecentWriteWindowMs: 500 })
      .swap("b", { urgent: true });
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
  });

  it("given a strict window smaller than the urgent one, when an urgent swap runs, then the smaller window applies", async () => {
    // Given a strict 1 s window and the default 2 s urgent window, slot written 1.5 s ago
    const lab = await labAB();
    await slotWrittenAgo(lab, 1500);
    // When
    const report = await lab.swapper({ recentWriteWindowMs: 1000 }).swap("b", { urgent: true });
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
  });
});

describe("swap engine: the exclusive lock queues instead of failing at once", () => {
  async function heldLock(lab: Lab, staleMs = 600_000) {
    return new SwapLock(join(lab.paths.home, "swap.lock"), lab.clock, staleMs).acquire();
  }

  it("given another swap holding the lock, when a swap asks for no wait, then it is refused with the lock-busy code", async () => {
    // Given
    const lab = await labAB();
    const held = await heldLock(lab);
    // When
    const report = await lab.swapper().swap("b");
    await held.release();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.LockBusy);
    expect(report.messages[0]).toContain("another swap is in progress");
  });

  it("given a holder that finishes during the wait, when a swap queues, then it takes the lock and commits", async () => {
    // Given
    const lab = await labAB();
    const held = await heldLock(lab);
    const sleeps: number[] = [];
    // When
    const report = await lab.swapper().swap("b", {
      waitMs: 1000,
      pollMs: 100,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 3) await held.release();
      },
    });
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(sleeps).toEqual([100, 100, 100]);
  });

  it("given a holder that never finishes, when the wait budget runs out, then it is refused having slept exactly the budget", async () => {
    // Given
    const lab = await labAB();
    const held = await heldLock(lab);
    const sleeps: number[] = [];
    // When
    const report = await lab.swapper().swap("b", {
      waitMs: 250,
      pollMs: 100,
      sleep: async (ms) => void sleeps.push(ms),
    });
    await held.release();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.LockBusy);
    expect(sleeps).toEqual([100, 100, 50]);
  });

  it("given a holder that dies while queued, when the swap polls, then it takes over the stale lock", async () => {
    // Given a lock owned by a process that is not alive for this swapper
    const lab = await labAB();
    const held = await heldLock(lab);
    const swapper = lab.swapper({ isProcessAlive: () => false });
    // When
    const report = await swapper.swap("b", { waitMs: 100, pollMs: 10, sleep: async () => undefined });
    await held.release();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.messages.join(" ")).toContain("taken over");
  });

  it("given a lock that expired, when a queued swap polls, then it takes over after the stale time", async () => {
    // Given
    const lab = await labAB();
    const held = await heldLock(lab, 60_000);
    lab.clock.advance(61_000);
    // When
    const report = await lab.swapper({ lockStaleMs: 60_000 }).swap("b", { waitMs: 100, pollMs: 10 });
    await held.release();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
  });
});

describe("swap engine: reconciling a refresh that lands before the credential write", () => {
  it("given Claude Code refreshing the outgoing token between the backup and the write, when the swap runs, then the newer token reaches the vault and the backup", async () => {
    // Given
    const lab = await labAB();
    const refreshed = account(lab, "a").credential(2);
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.WriteCredential) await lab.renewSlot(account(lab, "a"), 2);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    expect((await swapper.vault.get("a")).credential).toBe(refreshed);
    const journalId = report.journalId;
    if (journalId === null) throw new Error("no journal");
    const backup = await lab.keychain.read(backupService(journalId), KEYCHAIN_ACCOUNT);
    expect(backup).toContain("FICT-ACCESS-a-2");
  });

  it("given the same late refresh and a failure afterwards, when the swap rolls back, then the slot returns to the newer token, not the stale one", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.WriteCredential) await lab.renewSlot(account(lab, "a"), 2);
          if (step === SwapStep.WriteIdentity) throw new Error("injected failure");
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(2));
  });

  it("given an account switched outside cca between the backup and the write, when the swap runs, then it stops without overwriting it", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.WriteCredential) await lab.seedSlot(account(lab, "c"), 5);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.messages.join(" ")).toContain("identity changed");
    expect(await lab.readSlotCredential()).toBe(account(lab, "c").credential(5));
  });

  it("given a late write of something that is not a credential, when the swap runs, then it stops without overwriting it", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.WriteCredential) {
            await lab.keychain.write("Claude Code-credentials", KEYCHAIN_ACCOUNT, "not-a-credential");
          }
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.messages.join(" ")).toContain("unexpected shape");
    expect(await lab.readSlotCredential()).toBe("not-a-credential");
  });

  it("given the credential deleted just before the write, when the swap runs, then it proceeds (nothing to reconcile)", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.WriteCredential)
            await lab.keychain.delete("Claude Code-credentials", KEYCHAIN_ACCOUNT);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
  });
});

describe("swap engine: a concurrent overwrite after the write is detected and rolled back", () => {
  it("given a process refreshing the outgoing token right after the write, when verifying, then the swap rolls back keeping the NEWER outgoing token in the slot and the vault", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        afterStep: async (step) => {
          if (step === SwapStep.WriteIdentity) await lab.renewSlot(account(lab, "a"), 3);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.failedStep).toBe(SwapStep.Verify);
    expect(report.slotOverwritten).toBe(true);
    expect((await swapper.loadState()).activeAccountId).toBe("a");
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(3));
    expect((await swapper.vault.get("a")).credential).toBe(account(lab, "a").credential(3));
    expect(JSON.parse((await lab.readSlotJson()) ?? "{}").oauthAccount).toEqual(
      account(lab, "a").oauthAccount,
    );
    const backupText = await lab.keychain.read(backupService(report.journalId as string), KEYCHAIN_ACCOUNT);
    expect(decodeBackupEnvelope(backupText as string).slotCredential).toBe(account(lab, "a").credential(3));
  });

  it("given the slot overwritten with the outgoing token as it was at backup, when rolling back, then that same token is restored", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        afterStep: async (step) => {
          if (step === SwapStep.WriteIdentity) await lab.renewSlot(account(lab, "a"), 1);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
    expect((await swapper.vault.get("a")).credential).toBe(account(lab, "a").credential(1));
  });

  it("given the slot overwritten with something that is not a credential, when rolling back, then the backup is restored instead", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        afterStep: async (step) => {
          if (step === SwapStep.WriteIdentity)
            await lab.keychain.write("Claude Code-credentials", KEYCHAIN_ACCOUNT, "garbage");
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given the slot deleted after the write, when rolling back, then the backup is restored", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        afterStep: async (step) => {
          if (step === SwapStep.WriteIdentity)
            await lab.keychain.delete("Claude Code-credentials", KEYCHAIN_ACCOUNT);
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given a failure that is not an overwrite, when the swap rolls back, then it is not flagged as overwritten", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: (step) => {
          if (step === SwapStep.Verify) throw new Error("injected failure");
        },
      },
    );
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.failedStep).toBe(SwapStep.Verify);
    expect(report.slotOverwritten).toBeUndefined();
  });
});

describe("swap engine: many real parallel callers", () => {
  it("given 30 parallel urgent swaps that queue for the lock, when they all finish, then exactly one commits and the rest find the work done", async () => {
    // Given
    const lab = await labAB();
    // When
    const reports = await Promise.all(
      Array.from({ length: 30 }, () => lab.swapper().swap("b", { urgent: true, waitMs: 10_000, pollMs: 5 })),
    );
    // Then
    const count = (outcome: string): number => reports.filter((report) => report.outcome === outcome).length;
    expect(count(SwapOutcome.Committed)).toBe(1);
    expect(count(SwapOutcome.Noop)).toBe(29);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    const journal = await lab.swapper().listJournal();
    expect(journal.filter((record) => record.outcome === SwapOutcome.Committed)).toHaveLength(1);
  });

  it("given 30 parallel swaps that do not queue, when they all finish, then exactly one commits and every other one is refused as busy or finds the work done", async () => {
    // Given
    const lab = await labAB();
    // When
    const reports = await Promise.all(Array.from({ length: 30 }, () => lab.swapper().swap("b")));
    // Then
    expect(reports.filter((report) => report.outcome === SwapOutcome.Committed)).toHaveLength(1);
    for (const report of reports) {
      if (report.outcome === SwapOutcome.Refused) expect(report.refusalCode).toBe(SwapRefusalCode.LockBusy);
      else expect([SwapOutcome.Committed, SwapOutcome.Noop]).toContain(report.outcome);
    }
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
  });
});
