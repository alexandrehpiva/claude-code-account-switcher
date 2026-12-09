import { afterEach, describe, expect, it } from "vitest";
import { SLOT_SERVICE, SwapOutcome, SwapStep, type SwapStepName } from "../src/swap/constants.js";
import {
  createLabWithAAndB,
  FaultyKeychain,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
  listFiles,
  snapshotTree,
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

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) {
    throw new Error("fictitious account does not exist");
  }
  return found;
}

/** Observable slot and cca state, to prove the restore gave everything back. */
async function slotFingerprint(
  lab: Lab,
): Promise<{ credential: string | undefined; json: string | undefined; state: string }> {
  const state = await lab.swapper().loadState();
  return {
    credential: await lab.readSlotCredential(),
    json: await lab.readSlotJson(),
    state: JSON.stringify(state),
  };
}

const FAILING_STEPS: SwapStepName[] = [
  SwapStep.Backup,
  SwapStep.ReturnOutgoing,
  SwapStep.WriteCredential,
  SwapStep.WriteIdentity,
  SwapStep.Verify,
  SwapStep.Commit,
];
const PHASES = ["beforeStep", "afterStep"] as const;

describe.each(FAILING_STEPS.flatMap((step) => PHASES.map((phase) => ({ step, phase }))))(
  "injected failure: $phase of step $step",
  ({ step, phase }) => {
    it("given a failure at that point, when swapping to B, then it restores the slot byte for byte, keeps the state and releases the lock", async () => {
      // Given
      const lab = await labAB();
      await lab.renewSlot(account(lab, "a"), 2);
      const before = await slotFingerprint(lab);
      const swapper = lab.swapper(
        {},
        {
          [phase]: (current: SwapStepName) => {
            if (current === step) {
              throw new Error(`injected failure ${phase} ${step}: ${account(lab, "a").credential(2)}`);
            }
          },
        },
      );
      // When
      const report = await swapper.swap("b");
      // Then
      expect(report.outcome).toBe(SwapOutcome.RolledBack);
      expect(await slotFingerprint(lab)).toEqual(before);
      expect(await listFiles(lab.paths.home)).not.toContain("swap.lock");
      const journal = (await swapper.listJournal()).at(-1);
      expect(journal?.outcome).toBe(SwapOutcome.RolledBack);
      expect(journal?.failedStep).toBe(step);
      expect(journal?.reason).not.toContain("FICT-");
      expect(report.messages.join(" ")).not.toContain("FICT-");
      // And after the failure cca can still swap normally.
      const retry = await lab.swapper().swap("b");
      expect(retry.outcome).toBe(SwapOutcome.Committed);
      expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    });
  },
);

describe("real vault and file failures", () => {
  it("given a vault error when writing the credential to the slot (message carrying a secret), when swapping, then it restores and the error is masked", async () => {
    // Given
    const lab = await labAB();
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.errorMessage = `vault refused ${account(lab, "b").credential(1)}`;
    faulty.failWritesTo = (service) => service === SLOT_SERVICE;
    const before = await slotFingerprint(lab);
    // When
    const report = await lab.swapper({ keychain: faulty }).swap("b");
    // Then: the restore also writes to the slot and also fails
    expect(report.outcome).toBe(SwapOutcome.RestoreFailed);
    expect(report.messages.join(" ")).not.toContain("FICT-");
    const journal = (await lab.swapper().listJournal()).at(-1);
    expect(JSON.stringify(journal)).not.toContain("FICT-");
    // When: the vault recovers and you restore from the backup
    faulty.failWritesTo = null;
    const restored = await lab.swapper({ keychain: faulty }).restore(journal?.id ?? "");
    // Then
    expect(restored.outcome).toBe(SwapOutcome.Restored);
    const after = await slotFingerprint(lab);
    expect(after.credential).toBe(before.credential);
    expect(JSON.parse(after.json ?? "{}")).toEqual(JSON.parse(before.json ?? "{}"));
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("given a vault that stores a tampered value in the slot, when swapping, then the verification catches it and restores", async () => {
    // Given
    const lab = await labAB();
    const faulty = new FaultyKeychain(lab.keychain);
    let corrupt = true;
    faulty.corruptWritesTo = (service) => corrupt && service === SLOT_SERVICE;
    const before = await slotFingerprint(lab);
    const swapper = lab.swapper(
      { keychain: faulty },
      {
        afterStep: (step) => {
          if (step === SwapStep.Verify) {
            corrupt = false;
          }
        },
        beforeStep: (step) => {
          if (step === SwapStep.Commit) {
            throw new Error("should not get here");
          }
        },
      },
    );
    // When
    corrupt = true;
    const report = await swapper.swap("b");
    // Then: the restore also writes to the slot with corruption on, so it must fail visibly
    expect([SwapOutcome.RolledBack, SwapOutcome.RestoreFailed]).toContain(report.outcome);
    corrupt = false;
    if (report.outcome === SwapOutcome.RestoreFailed) {
      const restored = await lab.swapper().restore((await swapper.listJournal()).at(-1)?.id ?? "");
      expect(restored.outcome).toBe(SwapOutcome.Restored);
    }
    expect((await slotFingerprint(lab)).credential).toBe(before.credential);
  });

  it("given an invalid .claude.json, when swapping, then it refuses to touch it, nothing is changed and the file stays as it was", async () => {
    // Given
    const lab = await labAB();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(lab.slotJson, "{ this is not json");
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given a failure writing the backup to the vault, when swapping, then it does not touch the slot", async () => {
    // Given
    const lab = await labAB();
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.failWritesTo = (service) => service.startsWith("claude-accounts.backup.");
    const before = await slotFingerprint(lab);
    // When
    const report = await lab.swapper({ keychain: faulty }).swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await slotFingerprint(lab)).toEqual(before);
    expect(await lab.keychain.exists("claude-accounts.b", KEYCHAIN_ACCOUNT)).toBe(true);
  });
});
