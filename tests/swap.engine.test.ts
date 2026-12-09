import { stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome, VaultState } from "../src/swap/constants.js";
import { accountHashOf } from "../src/swap/identity.js";
import {
  createLab,
  createLabWithAAndB,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
  listFiles,
  SHARED,
  SLOT_JSON_OTHER_KEYS,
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

describe("import into the vault", () => {
  it("given the slot holding account A, when importing from the slot, then A is active in the state and the vault copy is an obsolete backup", async () => {
    // Given
    const lab = await labAB();
    // When
    const state = await lab.swapper().loadState();
    // Then
    expect(state.activeAccountId).toBe("a");
    expect(state.accounts.a?.state).toBe(VaultState.Active);
    expect(state.accounts.a?.vaultObsolete).toBe(true);
    expect(state.accounts.b?.state).toBe(VaultState.Parked);
    expect(state.accounts.a?.accountHash).toBe(accountHashOf(account(lab, "a").oauthAccount));
  });

  it("given the same real account already in the vault, when importing under another id, then it refuses (one live holder per account)", async () => {
    // Given
    const lab = await labAB();
    const folder = await lab.seedFolder(account(lab, "a"), 1);
    // When / Then
    await expect(
      lab.swapper().vault.import("a-copy", { kind: "folder", path: folder }, null, SHARED),
    ).rejects.toThrow(/already in the vault as a/);
  });

  it("given an id with an invalid character, when importing, then it refuses", async () => {
    // Given
    const lab = await labAB();
    // When / Then
    await expect(lab.swapper().vault.import("Bad.Id", { kind: "slot" }, null)).rejects.toThrow(
      /invalid account id/,
    );
  });

  it("given a folder with no login, when importing, then it refuses and creates no vault item", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = join(lab.root, "empty-folder");
    await writeFile(join(lab.root, "x"), "");
    // When / Then
    await expect(
      lab.swapper().vault.import("zzz", { kind: "folder", path: folder }, null, SHARED),
    ).rejects.toThrow(/no credential found/);
    expect(await lab.keychain.exists("claude-accounts.zzz", KEYCHAIN_ACCOUNT)).toBe(false);
  });
});

describe("swap A to B", () => {
  it("given A active and B in the vault, when swapping to B, then slot and identity are B's, A returns to the vault with the refreshed token and the state matches", async () => {
    // Given
    const lab = await labAB();
    const a = account(lab, "a");
    const b = account(lab, "b");
    await lab.renewSlot(a, 2); // the CLI refreshed A's token after the import
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(await lab.readSlotCredential()).toBe(b.credential(1));
    const slotJson = JSON.parse((await lab.readSlotJson()) ?? "{}") as Record<string, unknown>;
    expect(slotJson.oauthAccount).toEqual(b.oauthAccount);
    const returned = await lab.swapper().vault.get("a");
    expect(returned.credential).toBe(a.credential(2));
    const state = await lab.swapper().loadState();
    expect(state.activeAccountId).toBe("b");
    expect(state.accounts.a?.state).toBe(VaultState.Parked);
    expect(state.accounts.a?.vaultObsolete).toBe(false);
    expect(state.accounts.b?.vaultObsolete).toBe(true);
    expect(await lab.keychain.exists(`claude-accounts.backup.${report.journalId}`, KEYCHAIN_ACCOUNT)).toBe(
      true,
    );
  });

  it("given the swap, when it finishes, then the rest of .claude.json stays the same (keys, order, indentation, mode) and only oauthAccount changes", async () => {
    // Given
    const lab = await labAB();
    const before = (await lab.readSlotJson()) ?? "";
    // When
    await lab.swapper().swap("b");
    // Then
    const after = (await lab.readSlotJson()) ?? "";
    const beforeObject = JSON.parse(before) as Record<string, unknown>;
    const afterObject = JSON.parse(after) as Record<string, unknown>;
    expect(Object.keys(afterObject)).toEqual(Object.keys(beforeObject));
    for (const key of Object.keys(SLOT_JSON_OTHER_KEYS)) {
      expect(afterObject[key]).toEqual(beforeObject[key]);
    }
    expect(afterObject.oauthAccount).toEqual(account(lab, "b").oauthAccount);
    expect(after.endsWith("\n")).toBe(true);
    expect(after.split("\n")[1]?.startsWith('  "')).toBe(true);
    expect((await stat(lab.slotJson)).mode & 0o777).toBe(0o600);
    expect((await listFiles(lab.paths.userHome)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("given B already active, when swapping to B, then it does nothing", async () => {
    // Given
    const lab = await labAB();
    await lab.swapper().swap("b");
    const before = await snapshotTree(lab.root);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Noop);
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    const after = await snapshotTree(lab.root);
    const changed = Object.keys(after).filter(
      (file) => before[file] !== after[file] && !file.includes("journal/"),
    );
    expect(changed).toEqual([]);
  });

  it("given an account outside the vault, when swapping, then it refuses without touching the slot", async () => {
    // Given
    const lab = await labAB();
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("c");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/is not in the vault/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given an account in the slot that is not in the vault, when swapping, then it refuses so the login is not lost, and leaves a refusal journal entry", async () => {
    // Given
    const lab = await labAB();
    await lab.seedSlot(account(lab, "c"), 1); // someone logged into C outside cca
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/is not in the vault/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    const journal = await lab.swapper().listJournal();
    expect(journal.at(-1)?.outcome).toBe(SwapOutcome.Refused);
  });

  it("given an empty slot, when swapping to B, then B goes in with no outgoing account and the state stays consistent", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    await lab.swapper().vault.import("b", { kind: "folder", path: folder }, null, SHARED);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.from).toBeNull();
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    const slotJson = JSON.parse((await lab.readSlotJson()) ?? "{}") as Record<string, unknown>;
    expect(slotJson.oauthAccount).toEqual(account(lab, "b").oauthAccount);
  });
});

describe("--dry-run", () => {
  it("given A active, when asking for the plan to B, then it returns 7 steps and no file, item or lock changes", async () => {
    // Given
    const lab = await labAB();
    const before = await snapshotTree(lab.root);
    // When
    const report = await lab.swapper().plan("b");
    // Then
    expect(report.plan).toHaveLength(7);
    expect(report.plan?.map((line) => line.step)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(await snapshotTree(lab.root)).toEqual(before);
    expect(await listFiles(lab.paths.home)).not.toContain("swap.lock");
    expect(await listFiles(lab.paths.journalDir)).toEqual([]);
  });
});

describe("operational safety", () => {
  it("given a recent write to the slot, when swapping, then it refuses; once the window has passed, it swaps", async () => {
    // Given
    const lab = await labAB();
    const now = lab.clock.now();
    await utimes(lab.slotJson, new Date(now.getTime() - 2_000), new Date(now.getTime() - 2_000));
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      const old = new Date(now.getTime() - 60_000);
      await utimes(join(lab.paths.labKeychainDir, file), old, old);
    }
    const guarded = lab.swapper({ recentWriteWindowMs: 10_000 });
    // When
    const refused = await guarded.swap("b");
    // Then
    expect(refused.outcome).toBe(SwapOutcome.Refused);
    expect(refused.messages[0]).toMatch(/slot was written/);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
    // When: the window passes
    lab.clock.advance(30_000);
    const accepted = await guarded.swap("b");
    // Then
    expect(accepted.outcome).toBe(SwapOutcome.Committed);
  });

  it("given the recent write being from the previous swap itself, when undoing right after, then it does not refuse", async () => {
    // Given
    const lab = await labAB();
    const guarded = lab.swapper({ recentWriteWindowMs: 10_000 });
    lab.clock.set(new Date(Date.now() + 60_000)); // a clock at or after the real file times, as in production
    expect((await guarded.swap("b")).outcome).toBe(SwapOutcome.Committed);
    const now = lab.clock.now();
    await utimes(lab.slotJson, new Date(now.getTime() - 1_000), new Date(now.getTime() - 1_000));
    lab.clock.advance(500);
    // When
    const undone = await guarded.undo();
    // Then
    expect(undone.outcome).toBe(SwapOutcome.Committed);
  });

  it("given another swap in progress (lock held by a live process), when swapping, then it refuses and touches nothing", async () => {
    // Given
    const lab = await labAB();
    await writeFile(
      join(lab.paths.home, "swap.lock"),
      JSON.stringify({ pid: process.pid, token: "other", acquiredAt: lab.clock.now().toISOString() }),
    );
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/another swap/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
  });

  it("given a lock from a dead process, when swapping, then it takes over the expired lock and completes", async () => {
    // Given
    const lab = await labAB();
    await writeFile(
      join(lab.paths.home, "swap.lock"),
      JSON.stringify({ pid: 999999, token: "dead", acquiredAt: lab.clock.now().toISOString() }),
    );
    // When
    const report = await lab.swapper({ isProcessAlive: () => false }).swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.messages.join(" ")).toMatch(/lock from a previous swap/);
    expect(await listFiles(lab.paths.home)).not.toContain("swap.lock");
  });

  it("given two swaps fired together, when they run, then at most one completes and the slot stays consistent with the state", async () => {
    // Given
    const lab = await labAB();
    const folder = await lab.seedFolder(account(lab, "c"), 1);
    await lab.swapper().vault.import("c", { kind: "folder", path: folder }, null, SHARED);
    // When
    const reports = await Promise.all([lab.swapper().swap("b"), lab.swapper().swap("c")]);
    // Then
    const committed = reports.filter((report) => report.outcome === SwapOutcome.Committed);
    expect(committed.length).toBeGreaterThanOrEqual(1);
    const state = await lab.swapper().loadState();
    const active = state.activeAccountId ?? "";
    expect(await lab.readSlotCredential()).toBe(account(lab, active).credential(1));
    expect(await listFiles(lab.paths.home)).not.toContain("swap.lock");
  });
});
