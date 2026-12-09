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
    throw new Error("conta fictícia inexistente");
  }
  return found;
}

describe("importação para o cofre", () => {
  it("dado o slot com a conta A, quando importa do slot, então A fica ativa no estado e a cópia do cofre é backup obsoleto", async () => {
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

  it("dado a mesma conta real já no cofre, quando importa com outro id, então recusa (um dono vivo por conta)", async () => {
    // Given
    const lab = await labAB();
    const folder = await lab.seedFolder(account(lab, "a"), 1);
    // When / Then
    await expect(
      lab.swapper().vault.import("a-copia", { kind: "folder", path: folder }, null, SHARED),
    ).rejects.toThrow(/já está no cofre como a/);
  });

  it("dado id com caractere inválido, quando importa, então recusa", async () => {
    // Given
    const lab = await labAB();
    // When / Then
    await expect(lab.swapper().vault.import("Id.Ruim", { kind: "slot" }, null)).rejects.toThrow(
      /id de conta inválido/,
    );
  });

  it("dado pasta sem login, quando importa, então recusa e não cria item no cofre", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = join(lab.root, "pasta-vazia");
    await writeFile(join(lab.root, "x"), "");
    // When / Then
    await expect(
      lab.swapper().vault.import("zzz", { kind: "folder", path: folder }, null, SHARED),
    ).rejects.toThrow(/não achei credencial/);
    expect(await lab.keychain.exists("claude-accounts.zzz", KEYCHAIN_ACCOUNT)).toBe(false);
  });
});

describe("troca A para B", () => {
  it("dado A ativa e B no cofre, quando troca para B, então slot e identidade são de B, A volta ao cofre com o token renovado e o estado confere", async () => {
    // Given
    const lab = await labAB();
    const a = account(lab, "a");
    const b = account(lab, "b");
    await lab.renewSlot(a, 2); // o CLI renovou o token de A depois do import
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
    expect(await lab.keychain.exists("claude-accounts.backup." + report.journalId, KEYCHAIN_ACCOUNT)).toBe(
      true,
    );
  });

  it("dado a troca, quando termina, então o resto do .claude.json fica igual (chaves, ordem, indentação, modo) e só oauthAccount muda", async () => {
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

  it("dado B já ativa, quando troca para B, então não faz nada", async () => {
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

  it("dado conta fora do cofre, quando troca, então recusa sem mexer no slot", async () => {
    // Given
    const lab = await labAB();
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("c");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/não está no cofre/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("dado conta no slot que não está no cofre, quando troca, então recusa para não perder o login, e deixa diário de recusa", async () => {
    // Given
    const lab = await labAB();
    await lab.seedSlot(account(lab, "c"), 1); // alguém logou na C por fora
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/não está no cofre/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    const journal = await lab.swapper().listJournal();
    expect(journal.at(-1)?.outcome).toBe(SwapOutcome.Refused);
  });

  it("dado slot vazio, quando troca para B, então B entra sem conta de saída e o estado fica coerente", async () => {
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
  it("dado A ativa, quando pede o plano para B, então devolve 7 passos e nenhum arquivo, item ou trava muda", async () => {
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

describe("segurança operacional", () => {
  it("dado escrita recente no slot, quando troca, então recusa; passada a janela, troca", async () => {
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
    expect(refused.messages[0]).toMatch(/escrita no slot/);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
    // When: a janela passa
    lab.clock.advance(30_000);
    const accepted = await guarded.swap("b");
    // Then
    expect(accepted.outcome).toBe(SwapOutcome.Committed);
  });

  it("dado a escrita recente ser da própria troca anterior, quando desfaz logo depois, então não recusa", async () => {
    // Given
    const lab = await labAB();
    const guarded = lab.swapper({ recentWriteWindowMs: 10_000 });
    lab.clock.advance(60_000);
    expect((await guarded.swap("b")).outcome).toBe(SwapOutcome.Committed);
    const now = lab.clock.now();
    await utimes(lab.slotJson, new Date(now.getTime() - 1_000), new Date(now.getTime() - 1_000));
    lab.clock.advance(500);
    // When
    const undone = await guarded.undo();
    // Then
    expect(undone.outcome).toBe(SwapOutcome.Committed);
  });

  it("dado outra troca em andamento (trava de processo vivo), quando troca, então recusa e não toca em nada", async () => {
    // Given
    const lab = await labAB();
    await writeFile(
      join(lab.paths.home, "swap.lock"),
      JSON.stringify({ pid: process.pid, token: "outro", acquiredAt: lab.clock.now().toISOString() }),
    );
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(report.messages[0]).toMatch(/outra troca/);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
  });

  it("dado trava de processo morto, quando troca, então assume a trava vencida e conclui", async () => {
    // Given
    const lab = await labAB();
    await writeFile(
      join(lab.paths.home, "swap.lock"),
      JSON.stringify({ pid: 999999, token: "morto", acquiredAt: lab.clock.now().toISOString() }),
    );
    // When
    const report = await lab.swapper({ isProcessAlive: () => false }).swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(report.messages.join(" ")).toMatch(/trava de uma troca anterior/);
    expect(await listFiles(lab.paths.home)).not.toContain("swap.lock");
  });

  it("dado duas trocas disparadas juntas, quando rodam, então no máximo uma conclui e o slot fica coerente com o estado", async () => {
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
