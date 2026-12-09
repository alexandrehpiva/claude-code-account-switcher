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
    throw new Error("fictitious account does not exist");
  }
  return found;
}

/** All fictitious secrets and identities across every generation used in these tests. */
function plantedSecrets(lab: Lab): string[] {
  const values: string[] = [];
  for (const id of ["a", "b", "c"]) {
    for (let generation = 1; generation <= 4; generation += 1) {
      values.push(...account(lab, id).secrets(generation));
    }
  }
  return values;
}

describe("no secret leaks into the journal, state, support files or output", () => {
  it("given good swaps, an injected failure, restore and undo, when scanning CCA_HOME (except the lab vault), the user folder and the messages, then no planted value appears", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.errorMessage = `vault failed with ${account(lab, "a").credential(1)} and ${String(account(lab, "a").oauthAccount.emailAddress)}`;
    const outputs: string[] = [];
    const collect = (messages: readonly string[]): void => {
      outputs.push(...messages);
    };

    // When: good swap, refresh, injected failure, manual restore, undo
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

    // Then: output
    const joinedOutput = outputs.join("\n");
    for (const secret of plantedSecrets(lab)) {
      expect(joinedOutput).not.toContain(secret);
    }
    // Then: cca files outside the lab vault (journal, state, lock, temporaries)
    const files = (await listFiles(lab.paths.home)).filter((file) => !file.startsWith("lab-keychain/"));
    expect(files.some((file) => file.startsWith("journal/"))).toBe(true);
    for (const file of files) {
      const content = await readFile(join(lab.paths.home, file), "utf8");
      for (const secret of plantedSecrets(lab)) {
        expect(content, `secret in ${file}`).not.toContain(secret);
      }
      expect((await stat(join(lab.paths.home, file))).mode & 0o077, `mode of ${file}`).toBe(0);
    }
    // Then: the user folder holds only .claude.json (the slot) and no leftover temporary
    expect((await listFiles(lab.paths.userHome)).filter((file) => file !== ".claude.json")).toEqual([]);
  });

  it("given cca's own vault, when listing the items on disk, then item content lives only in the lab vault (no secret outside it)", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await lab.swapper().swap("b");
    // When
    const outside = (await listFiles(lab.root)).filter(
      (file) =>
        !file.startsWith("cca-home/lab-keychain/") &&
        file !== "user-home/.claude.json" &&
        !file.startsWith("folder-"),
    );
    // Then
    for (const file of outside) {
      const content = await readFile(join(lab.root, file), "utf8");
      for (const secret of plantedSecrets(lab)) {
        expect(content, `secret in ${file}`).not.toContain(secret);
      }
    }
  });
});
