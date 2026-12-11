import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome } from "../src/swap/constants.js";
import { refreshTokenOf } from "../src/swap/envelope.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import { createLab, type FictionalAccount, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

/** A is live in the slot (shared token, generation 1); B is parked. The owner then logs A in independently. */
async function setup(options: { independentLogin: boolean }) {
  const lab = await createLab();
  labs.push(lab);
  const a = lab.accounts.a as FictionalAccount;
  const b = lab.accounts.b as FictionalAccount;
  await lab.seedSlot(a, 1);
  const swapper = lab.swapper();
  await swapper.vault.import("a", { kind: "slot" }, null);
  await swapper.vault.import("b", { kind: "folder", path: await lab.seedFolder(b, 1) }, null, {
    allowSharedOwner: true,
  });
  if (options.independentLogin) {
    await swapper.vault.recordLogin("a", a.credential(9), a.oauthAccount, null, true);
  }
  return { lab, swapper, a };
}

async function vaultRefresh(lab: Lab, swapper: ReturnType<Lab["swapper"]>): Promise<string | undefined> {
  void lab;
  return refreshTokenOf((await swapper.vault.get("a")).credential);
}

describe("an independent login stays independent when the account leaves the slot", () => {
  it("given an independent login done while the account was live in the slot, when it leaves, then the vault keeps the independent token", async () => {
    // Given
    const { lab, swapper, a } = await setup({ independentLogin: true });
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(await vaultRefresh(lab, swapper)).toBe(refreshTokenOf(a.credential(9)));
    const state = await new SwapStateStore(swapStatePath(lab.paths)).load();
    expect(state.accounts.a?.vaultIndependent).toBe(true);
  });

  it("given no independent login, when the account leaves, then the vault gets the slot token as before", async () => {
    // Given
    const { lab, swapper, a } = await setup({ independentLogin: false });
    await lab.renewSlot(a, 2);
    // When
    await swapper.swap("b");
    // Then
    expect(await vaultRefresh(lab, swapper)).toBe(refreshTokenOf(a.credential(2)));
  });

  it("given an independent copy swapped in and refreshed by Claude Code, when it leaves again, then the refreshed token is stored", async () => {
    // Given
    const { lab, swapper, a } = await setup({ independentLogin: true });
    await swapper.swap("b");
    await swapper.swap("a");
    await lab.renewSlot(a, 10);
    // When
    await swapper.swap("b");
    // Then
    expect(await vaultRefresh(lab, swapper)).toBe(refreshTokenOf(a.credential(10)));
    expect((await new SwapStateStore(swapStatePath(lab.paths)).load()).accounts.a?.vaultIndependent).toBe(
      false,
    );
  });
});
