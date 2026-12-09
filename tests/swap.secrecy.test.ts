import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SwapOutcome, SwapStep } from "../src/swap/constants.js";
import {
  createLabWithAAndB,
  FaultyKeychain,
  type FictionalAccount,
  type Lab,
  listFiles,
} from "./swap-helpers.js";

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

/** Todos os segredos e identidades fictícios em qualquer geração usada nestes testes. */
function plantedSecrets(lab: Lab): string[] {
  const values: string[] = [];
  for (const id of ["a", "b", "c"]) {
    for (let generation = 1; generation <= 4; generation += 1) {
      values.push(...account(lab, id).secrets(generation));
    }
  }
  return values;
}

describe("nenhum segredo vaza para diário, estado, arquivos de apoio ou saída", () => {
  it("dado trocas boas, falha injetada, restauração e desfazer, quando varre CCA_HOME (exceto o cofre de laboratório), a pasta do usuário e as mensagens, então nenhum valor plantado aparece", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.errorMessage = `cofre falhou com ${account(lab, "a").credential(1)} e ${String(account(lab, "a").oauthAccount.emailAddress)}`;
    const outputs: string[] = [];
    const collect = (messages: readonly string[]): void => {
      outputs.push(...messages);
    };

    // When: troca boa, renovação, falha injetada, restauração manual, desfazer
    const good = await lab.swapper().swap("b");
    collect(good.messages);
    await lab.renewSlot(account(lab, "b"), 2);
    const failing = lab.swapper(
      { keychain: faulty },
      {
        afterStep: (step) => {
          if (step === SwapStep.WriteIdentity) {
            faulty.failWritesTo = (service) => service === "Claude Code-credentials";
            throw new Error(faulty.errorMessage);
          }
        },
      },
    );
    const broken = await failing.swap("a");
    collect(broken.messages);
    expect(broken.outcome).toBe(SwapOutcome.RestoreFailed);
    faulty.failWritesTo = null;
    const restored = await lab.swapper({ keychain: faulty }).restore(broken.journalId ?? "");
    collect(restored.messages);
    const planned = await lab.swapper().plan("a");
    collect(planned.messages);
    collect((planned.plan ?? []).map((line) => line.text));
    const undone = await lab.swapper().undo();
    collect(undone.messages);

    // Then: saída
    const joinedOutput = outputs.join("\n");
    for (const secret of plantedSecrets(lab)) {
      expect(joinedOutput).not.toContain(secret);
    }
    // Then: arquivos do cca fora do cofre de laboratório (diário, estado, trava, temporários)
    const files = (await listFiles(lab.paths.home)).filter((file) => !file.startsWith("lab-keychain/"));
    expect(files.some((file) => file.startsWith("journal/"))).toBe(true);
    for (const file of files) {
      const content = await readFile(join(lab.paths.home, file), "utf8");
      for (const secret of plantedSecrets(lab)) {
        expect(content, `segredo em ${file}`).not.toContain(secret);
      }
      expect((await stat(join(lab.paths.home, file))).mode & 0o077, `modo de ${file}`).toBe(0);
    }
    // Then: na pasta do usuário só o .claude.json (que é o slot) e nenhum temporário esquecido
    expect((await listFiles(lab.paths.userHome)).filter((file) => file !== ".claude.json")).toEqual([]);
  });

  it("dado o cofre próprio, quando lista os itens em disco, então o conteúdo de cada item é só do cofre de laboratório (não há segredo fora dele)", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await lab.swapper().swap("b");
    // When
    const outside = (await listFiles(lab.root)).filter(
      (file) =>
        !file.startsWith("cca-home/lab-keychain/") &&
        file !== "user-home/.claude.json" &&
        !file.startsWith("pasta-"),
    );
    // Then
    for (const file of outside) {
      const content = await readFile(join(lab.root, file), "utf8");
      for (const secret of plantedSecrets(lab)) {
        expect(content, `segredo em ${file}`).not.toContain(secret);
      }
    }
  });
});
