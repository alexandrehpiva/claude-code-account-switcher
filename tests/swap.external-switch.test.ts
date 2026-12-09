import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome, VaultState } from "../src/swap/constants.js";
import { createLabWithAAndB, type FictionalAccount, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) {
    throw new Error("fictitious account does not exist");
  }
  return found;
}

describe("swap done outside cca (the extension's Switch account)", () => {
  it("given a cca swap to B and then the user going back to A through the extension, when cca looks at the slot, then it adjusts the state without touching the slot", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const swapper = lab.swapper({ recentWriteWindowMs: 0 });
    expect((await swapper.swap("b")).outcome).toBe(SwapOutcome.Committed);
    await lab.seedSlot(account(lab, "a"), 7); // fresh login of A done by the extension
    const slotBefore = await lab.readSlotCredential();
    // When
    const notice = await swapper.syncWithSlot();
    // Then
    expect(notice).toContain("switched outside cca");
    const state = await swapper.loadState();
    expect(state.activeAccountId).toBe("a");
    expect(state.accounts.a?.state).toBe(VaultState.Active);
    expect(state.accounts.b?.state).toBe(VaultState.Parked);
    expect(await lab.readSlotCredential()).toBe(slotBefore);
    expect(await swapper.syncWithSlot()).toBeNull();
  });

  it("given an outside switch to A, when cca swaps to B, then A's new extension login is returned to the vault and B goes in", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const swapper = lab.swapper({ recentWriteWindowMs: 0 });
    await swapper.swap("b");
    await lab.seedSlot(account(lab, "a"), 7);
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.messages[0]).toContain("switched outside cca");
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    const state = await swapper.loadState();
    expect(state.activeAccountId).toBe("b");
    expect(state.accounts.a?.state).toBe(VaultState.Parked);
  });
});
