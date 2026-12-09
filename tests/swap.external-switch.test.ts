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
    throw new Error("conta fictícia inexistente");
  }
  return found;
}

describe("troca feita por fora do cca (Switch account da extensão)", () => {
  it("dado troca do cca para B e depois o dono voltando para A pela extensão, quando o cca olha o slot, então ajusta o estado sem tocar no slot", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const swapper = lab.swapper({ recentWriteWindowMs: 0 });
    expect((await swapper.swap("b")).outcome).toBe(SwapOutcome.Committed);
    await lab.seedSlot(account(lab, "a"), 7); // login novo de A feito pela extensão
    const slotBefore = await lab.readSlotCredential();
    // When
    const notice = await swapper.syncWithSlot();
    // Then
    expect(notice).toContain("trocada por fora do cca");
    const state = await swapper.loadState();
    expect(state.activeAccountId).toBe("a");
    expect(state.accounts.a?.state).toBe(VaultState.Active);
    expect(state.accounts.b?.state).toBe(VaultState.Parked);
    expect(await lab.readSlotCredential()).toBe(slotBefore);
    expect(await swapper.syncWithSlot()).toBeNull();
  });

  it("dado troca por fora para A, quando o cca troca para B, então devolve ao cofre de A o login novo da extensão e B entra", async () => {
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
    expect(report.messages[0]).toContain("trocada por fora do cca");
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    const state = await swapper.loadState();
    expect(state.activeAccountId).toBe("b");
    expect(state.accounts.a?.state).toBe(VaultState.Parked);
  });
});
