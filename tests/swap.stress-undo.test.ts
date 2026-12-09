import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome } from "../src/swap/constants.js";
import { createLabWithAAndB, type FictionalAccount, type Lab } from "./swap-helpers.js";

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

describe("20 A, B, A swaps without losing a credential", () => {
  it("given the CLI refreshing the active account's token between swaps, when doing 20 swaps, then each account keeps its own newest token and the slot stays consistent", async () => {
    // Given
    const lab = await labAB();
    const generation: Record<string, number> = { a: 1, b: 1 };
    const swapper = lab.swapper();
    let active = "a";
    // When
    for (let round = 0; round < 20; round += 1) {
      const next = active === "a" ? "b" : "a";
      const report = await swapper.swap(next);
      expect(report.outcome).toBe(SwapOutcome.Committed);
      active = next;
      // Consistency right after each swap: credential and identity of the same account.
      const slot = JSON.parse((await lab.readSlotJson()) ?? "{}") as { oauthAccount: unknown };
      expect(slot.oauthAccount).toEqual(account(lab, active).oauthAccount);
      expect(await lab.readSlotCredential()).toBe(account(lab, active).credential(generation[active] ?? 0));
      // The CLI refreshes the token of the account that just came in.
      generation[active] = (generation[active] ?? 0) + 1;
      await lab.renewSlot(account(lab, active), generation[active] ?? 0);
      lab.clock.advance(1_000);
    }
    // Then
    expect(active).toBe("a");
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(generation.a ?? 0));
    const parked = await swapper.vault.get("b");
    expect(parked.credential).toBe(account(lab, "b").credential(generation.b ?? 0));
    const journal = await swapper.listJournal();
    expect(journal.filter((record) => record.outcome === SwapOutcome.Committed)).toHaveLength(20);
  });
});

describe("--undo", () => {
  it("given a swap from A to B with B refreshed afterwards, when undoing, then A is active again with its token and B is parked with the refreshed token", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper();
    await swapper.swap("b");
    await lab.renewSlot(account(lab, "b"), 2);
    // When
    const undone = await swapper.undo();
    // Then
    expect(undone.outcome).toBe(SwapOutcome.Committed);
    expect(undone.to).toBe("a");
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
    expect((await swapper.vault.get("b")).credential).toBe(account(lab, "b").credential(2));
    const state = await swapper.loadState();
    expect(state.activeAccountId).toBe("a");
    const records = await swapper.listJournal();
    expect(records.find((record) => record.undoneBy !== null)?.id).toBe(records[0]?.id);
  });

  it("given no swap done, when undoing, then it refuses", async () => {
    // Given
    const lab = await labAB();
    // When
    const report = await lab.swapper().undo();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
  });

  it("given the active account switched outside cca after the swap, when undoing, then it refuses", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper();
    await swapper.swap("b");
    await lab.seedSlot(account(lab, "a"), 5); // login outside cca: A is back in the slot
    const state = await swapper.loadState();
    await (await import("../src/swap/state-store.js")).SwapStateStore.prototype.save.call(
      new (await import("../src/swap/state-store.js")).SwapStateStore(
        (await import("../src/swap/state-store.js")).swapStatePath(lab.paths),
      ),
      { ...state, activeAccountId: "a" },
    );
    // When
    const report = await swapper.undo();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(5));
  });
});
