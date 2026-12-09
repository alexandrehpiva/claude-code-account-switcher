import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { replaceOauthAccount } from "../src/swap/claude-json.js";
import { SLOT_SERVICE, SwapOutcome, SwapStep } from "../src/swap/constants.js";
import { SwapRefusalCode } from "../src/swap/errors.js";
import { SwapLock } from "../src/swap/lock.js";
import { backupService, vaultService } from "../src/swap/vault.js";
import {
  createLab,
  createLabWithAAndB,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

async function labAB(): Promise<Lab> {
  const lab = await createLabWithAAndB();
  labs.push(lab);
  return lab;
}

async function emptyLab(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  return lab;
}

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) throw new Error("fictitious account does not exist");
  return found;
}

describe("swap engine: dry-run plan", () => {
  it("given the target is already active, when planning, then it reports nothing to do", async () => {
    // Given
    const lab = await labAB();

    // When
    const report = await lab.swapper().plan("a");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Noop);
    expect(report.messages).toEqual(["account a is already active; nothing to do"]);
    expect(report.plan).toBeUndefined();
  });

  it("given a parked account that came from a folder, when planning, then it warns the folder may hold the same credential", async () => {
    // Given
    const lab = await labAB();

    // When
    const report = await lab.swapper().plan("b");

    // Then
    expect(report.plan?.length).toBeGreaterThan(3);
    expect(report.messages.join(" ")).toContain(
      "came from a folder that may still hold the same live credential",
    );
  });

  it("given a parked account whose vault copy went stale after an outside switch, when planning, then it warns and mentions the external change", async () => {
    // Given
    const lab = await labAB();
    await lab.seedSlot(account(lab, "b"), 2);

    // When
    const report = await lab.swapper().plan("a");

    // Then
    expect(report.messages[0]).toContain("switched outside cca");
    expect(report.messages.join(" ")).toContain("the vault copy of a may be stale");
  });

  it("given an unknown account, when planning, then it is refused", async () => {
    const lab = await labAB();
    const report = await lab.swapper().plan("zzz");
    expect(report.outcome).toBe(SwapOutcome.Refused);
  });
});

describe("swap engine: outside switches and preflight refusals", () => {
  it("given an outside switch to an account the vault does not know, when swapping, then the notice leads the messages and the engine refuses to lose it", async () => {
    // Given
    const lab = await labAB();
    await lab.seedSlot(account(lab, "c"), 1);

    // When
    const report = await lab.swapper().swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toContain("not in the vault");
    expect(report.messages.join(" ")).toContain("store it first");
  });

  it("given a slot with a credential but no identity, when swapping, then it refuses with the incoherent-slot code", async () => {
    // Given
    const lab = await emptyLab();
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: "slot" }, null);
    await lab
      .swapper()
      .vault.recordLogin("b", account(lab, "b").credential(1), account(lab, "b").oauthAccount, null, false);
    await replaceOauthAccount(lab.slotJson, undefined);

    // When
    const report = await lab.swapper().swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.IncoherentSlot);
    expect(report.messages.join(" ")).toContain("credential but no identity");
  });

  it("given a slot with an identity but no credential, when swapping, then it refuses with the incoherent-slot code", async () => {
    // Given
    const lab = await labAB();
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);

    // When
    const report = await lab.swapper().swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.refusalCode).toBe(SwapRefusalCode.IncoherentSlot);
    expect(report.messages[0]).toContain("identity but no credential");
  });

  it("given an empty slot, when swapping to a vault account, then it installs it with no outgoing account", async () => {
    // Given
    const lab = await emptyLab();
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: "slot" }, null);
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);
    await replaceOauthAccount(lab.slotJson, undefined);

    // When
    const report = await lab.swapper().swap("a");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.from).toBeNull();
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given a swap that fails after writing into an empty slot, when it rolls back, then the slot is empty again and the created .claude.json is gone", async () => {
    // Given
    const lab = await emptyLab();
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: "slot" }, null);
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);
    await replaceOauthAccount(lab.slotJson, undefined);
    await rm(lab.slotJson, { force: true });
    const swapper = lab.swapper(
      {},
      {
        afterStep: (step) => {
          if (step === SwapStep.WriteIdentity) throw new Error("injected");
        },
      },
    );

    // When
    const report = await swapper.swap("a");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await lab.readSlotCredential()).toBeUndefined();
    expect(await lab.readSlotJson()).toBeUndefined();
  });

  it("given the vault state disagreeing with the vault item, when swapping, then it refuses and asks to re-import", async () => {
    // Given
    const lab = await labAB();
    await lab.keychain.write(
      vaultService("b"),
      KEYCHAIN_ACCOUNT,
      JSON.stringify({
        version: 1,
        credential: account(lab, "c").credential(1),
        oauthAccount: account(lab, "c").oauthAccount,
        savedAt: "2026-12-07T12:00:00.000Z",
      }),
    );

    // When
    const report = await lab.swapper().swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toContain("disagree");
  });

  it("given a credential written moments ago by another process, when swapping with a window, then it refuses; after the window passes it proceeds", async () => {
    // Given
    const lab = await labAB();
    await lab.renewSlot(account(lab, "a"), 2);
    lab.clock.set(new Date());
    const strict = lab.swapper({ recentWriteWindowMs: 600_000 });

    // When
    const blocked = await strict.swap("b");
    lab.clock.advance(3_600_000);
    const later = await strict.swap("b");

    // Then
    expect(blocked.outcome).toBe(SwapOutcome.Refused);
    expect(blocked.refusalCode).toBe(SwapRefusalCode.RecentSlotWrite);
    expect(later.outcome).toBe(SwapOutcome.Committed);
  });

  it("given a missing .claude.json but a recent credential, when swapping with a window, then the missing file is tolerated", async () => {
    // Given
    const lab = await emptyLab();
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: "slot" }, null);
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);
    await replaceOauthAccount(lab.slotJson, undefined);
    await rm(lab.slotJson, { force: true });

    // When
    const report = await lab.swapper({ recentWriteWindowMs: 600_000 }).swap("a");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
  });
});

describe("swap engine: failures between the steps", () => {
  it("given a slot credential that is not a Claude credential, when swapping, then it rolls back without returning it to the vault", async () => {
    // Given
    const lab = await labAB();
    await lab.keychain.write(SLOT_SERVICE, KEYCHAIN_ACCOUNT, "not-a-credential");

    // When
    const report = await lab.swapper().swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.messages.join(" ")).toContain("expected shape");
    expect(await lab.readSlotCredential()).toBe("not-a-credential");
  });

  it("given the slot identity tampered before verification, when swapping, then verification detects the hybrid account and rolls back", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.Verify) {
            await replaceOauthAccount(lab.slotJson, account(lab, "c").oauthAccount);
          }
        },
      },
    );

    // When
    const report = await swapper.swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.messages.join(" ")).toContain("hybrid account");
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given the returned vault copy altered before verification, when swapping, then it rolls back", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        beforeStep: async (step) => {
          if (step === SwapStep.Verify) {
            await lab
              .swapper()
              .vault.put("a", account(lab, "a").credential(9), account(lab, "a").oauthAccount);
          }
        },
      },
    );

    // When
    const report = await swapper.swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(report.messages.join(" ")).toContain("return of the outgoing account to the vault does not match");
  });

  it("given a restore that cannot be verified, when the automatic restore fails, then it is reported as restore_failed with the manual command", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper(
      {},
      {
        afterStep: async (step) => {
          if (step === SwapStep.WriteIdentity) {
            // Make the rollback's identity readback impossible: the file becomes invalid JSON.
            await writeFile(lab.slotJson, "{broken");
            throw new Error("injected");
          }
        },
      },
    );

    // When
    const report = await swapper.swap("b");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RestoreFailed);
    expect(report.messages[1]).toContain(`cca swap --restore ${report.journalId}`);
  });
});

describe("swap engine: undo, restore and backups", () => {
  it("given nothing was ever swapped, when undoing, then it says there is nothing to undo", async () => {
    const lab = await labAB();
    const report = await lab.swapper().undo();
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages).toEqual(["there is no completed swap to undo"]);
  });

  it("given the active account changed outside cca after a swap, when undoing, then it refuses", async () => {
    // Given
    const lab = await labAB();
    await lab.swapper().swap("b");
    await lab.seedSlot(account(lab, "a"), 3);
    await lab.swapper().syncWithSlot();

    // When
    const report = await lab.swapper().undo();

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toContain("changed after the last swap");
  });

  it("given a completed swap, when undoing twice, then the second undo goes forward again", async () => {
    // Given
    const lab = await labAB();
    await lab.swapper().swap("b");

    // When
    const first = await lab.swapper().undo();
    const second = await lab.swapper().undo();

    // Then
    expect(first.outcome).toBe(SwapOutcome.Committed);
    expect(first.to).toBe("a");
    expect(second.outcome).toBe(SwapOutcome.Committed);
    expect(second.to).toBe("b");
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
  });

  it("given a swap whose backup item was deleted, when restoring, then it is refused and journaled", async () => {
    // Given
    const lab = await labAB();
    const swap = await lab.swapper().swap("b");
    await lab.keychain.delete(backupService(swap.journalId ?? ""), KEYCHAIN_ACCOUNT);

    // When
    const report = await lab.swapper().restore(swap.journalId ?? "");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toContain("no longer exists");
  });

  it("given a corrupted backup item, when restoring, then it fails as restore_failed and the slot is left as it was", async () => {
    // Given
    const lab = await labAB();
    const swap = await lab.swapper().swap("b");
    await lab.keychain.write(backupService(swap.journalId ?? ""), KEYCHAIN_ACCOUNT, "CORRUPT-SECRET-TEXT");

    // When
    const report = await lab.swapper().restore(swap.journalId ?? "");

    // Then
    expect(report.outcome).toBe(SwapOutcome.RestoreFailed);
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
  });

  it("given another swap holding the lock, when restoring, then it is refused and the held lock is left alone", async () => {
    // Given
    const lab = await labAB();
    const swap = await lab.swapper().swap("b");
    const held = await new SwapLock(join(lab.paths.home, "swap.lock"), lab.clock, 600_000).acquire();

    // When
    const report = await lab.swapper().restore(swap.journalId ?? "");

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toContain("another swap is in progress");
    await held.release();
  });

  it("given a backup retention of one, when swapping repeatedly, then only the newest backup remains in the vault", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper({ backupRetention: 1 });

    // When
    const first = await swapper.swap("b");
    const second = await swapper.swap("a");
    const third = await swapper.swap("b");

    // Then
    expect(await lab.keychain.exists(backupService(first.journalId ?? ""), KEYCHAIN_ACCOUNT)).toBe(false);
    expect(await lab.keychain.exists(backupService(second.journalId ?? ""), KEYCHAIN_ACCOUNT)).toBe(false);
    expect(await lab.keychain.exists(backupService(third.journalId ?? ""), KEYCHAIN_ACCOUNT)).toBe(true);
  });
});
