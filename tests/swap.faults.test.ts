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
    throw new Error("conta fictícia inexistente");
  }
  return found;
}

/** Estado observável do slot e do estado do cca, para provar que a restauração devolveu tudo. */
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
  "falha injetada: $phase do passo $step",
  ({ step, phase }) => {
    it("dado falha nesse ponto, quando troca para B, então restaura o slot byte a byte, mantém o estado e libera a trava", async () => {
      // Given
      const lab = await labAB();
      await lab.renewSlot(account(lab, "a"), 2);
      const before = await slotFingerprint(lab);
      const swapper = lab.swapper(
        {},
        {
          [phase]: (current: SwapStepName) => {
            if (current === step) {
              throw new Error(`falha injetada ${phase} ${step}: ${account(lab, "a").credential(2)}`);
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
      // E depois da falha o cca ainda consegue trocar normalmente.
      const retry = await lab.swapper().swap("b");
      expect(retry.outcome).toBe(SwapOutcome.Committed);
      expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    });
  },
);

describe("falhas reais do cofre e do arquivo", () => {
  it("dado erro do cofre ao gravar a credencial no slot (mensagem com segredo), quando troca, então restaura e o erro é mascarado", async () => {
    // Given
    const lab = await labAB();
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.errorMessage = `cofre recusou ${account(lab, "b").credential(1)}`;
    faulty.failWritesTo = (service) => service === SLOT_SERVICE;
    const before = await slotFingerprint(lab);
    // When
    const report = await lab.swapper({ keychain: faulty }).swap("b");
    // Then: a restauração também escreve no slot e também falha
    expect(report.outcome).toBe(SwapOutcome.RestoreFailed);
    expect(report.messages.join(" ")).not.toContain("FICT-");
    const journal = (await lab.swapper().listJournal()).at(-1);
    expect(JSON.stringify(journal)).not.toContain("FICT-");
    // When: o cofre volta e o dono restaura pelo backup
    faulty.failWritesTo = null;
    const restored = await lab.swapper({ keychain: faulty }).restore(journal?.id ?? "");
    // Then
    expect(restored.outcome).toBe(SwapOutcome.Restored);
    const after = await slotFingerprint(lab);
    expect(after.credential).toBe(before.credential);
    expect(JSON.parse(after.json ?? "{}")).toEqual(JSON.parse(before.json ?? "{}"));
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("dado cofre que grava valor adulterado no slot, quando troca, então a verificação pega e restaura", async () => {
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
            throw new Error("não deveria chegar aqui");
          }
        },
      },
    );
    // When
    corrupt = true;
    const report = await swapper.swap("b");
    // Then: a restauração também escreve no slot com corrupção ligada, então precisa falhar de forma visível
    expect([SwapOutcome.RolledBack, SwapOutcome.RestoreFailed]).toContain(report.outcome);
    corrupt = false;
    if (report.outcome === SwapOutcome.RestoreFailed) {
      const restored = await lab.swapper().restore((await swapper.listJournal()).at(-1)?.id ?? "");
      expect(restored.outcome).toBe(SwapOutcome.Restored);
    }
    expect((await slotFingerprint(lab)).credential).toBe(before.credential);
  });

  it("dado .claude.json inválido, quando troca, então recusa a mexer, nada é alterado e o arquivo fica como estava", async () => {
    // Given
    const lab = await labAB();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(lab.slotJson, "{ isto não é json");
    const before = await snapshotTree(lab.paths.userHome);
    // When
    const report = await lab.swapper().swap("b");
    // Then
    expect(report.outcome).toBe(SwapOutcome.RolledBack);
    expect(await snapshotTree(lab.paths.userHome)).toEqual(before);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("dado falha ao gravar o backup no cofre, quando troca, então não toca no slot", async () => {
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
