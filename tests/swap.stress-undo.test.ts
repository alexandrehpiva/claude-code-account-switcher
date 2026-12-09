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
    throw new Error("conta fictícia inexistente");
  }
  return found;
}

describe("20 trocas A, B, A sem perder credencial", () => {
  it("dado o CLI renovando o token da conta ativa entre trocas, quando faz 20 trocas, então cada conta guarda o token mais novo dela e o slot sempre coerente", async () => {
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
      // Coerência logo após cada troca: credencial e identidade da mesma conta.
      const slot = JSON.parse((await lab.readSlotJson()) ?? "{}") as { oauthAccount: unknown };
      expect(slot.oauthAccount).toEqual(account(lab, active).oauthAccount);
      expect(await lab.readSlotCredential()).toBe(account(lab, active).credential(generation[active] ?? 0));
      // O CLI renova o token da conta que acabou de entrar.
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
  it("dado troca A para B com B renovada depois, quando desfaz, então A volta ativa com o token dela e B fica guardada com o token renovado", async () => {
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

  it("dado nenhuma troca feita, quando desfaz, então recusa", async () => {
    // Given
    const lab = await labAB();
    // When
    const report = await lab.swapper().undo();
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
  });

  it("dado a conta ativa trocada por fora depois da troca, quando desfaz, então recusa", async () => {
    // Given
    const lab = await labAB();
    const swapper = lab.swapper();
    await swapper.swap("b");
    await lab.seedSlot(account(lab, "a"), 5); // login por fora: A volta ao slot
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
