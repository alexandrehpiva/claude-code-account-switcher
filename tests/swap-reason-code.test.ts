import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { enable, FakeCommands, runCca, seedUsage, setup, UNATTENDED } from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

async function swapLogJson(lab: Lab): Promise<Record<string, unknown>[]> {
  const out: string[] = [];
  const program = new Command("cca").exitOverride();
  registerSwapCommands(program, {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => out.push(text), err: () => undefined },
    setExitCode: () => undefined,
    keychainAccount: KEYCHAIN_ACCOUNT,
  });
  await program.parseAsync(["swap-log", "--json"], { from: "user" });
  return JSON.parse(out.join("\n")) as Record<string, unknown>[];
}

describe("reasonCode in the swap journal", () => {
  it("given an unattended swap that commits, when swap-log runs, then the journal and its JSON carry the decision code", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 40, 91);
    await seedUsage(lab, "b", 0);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    const [record] = await swapLogJson(lab);
    expect(record).toMatchObject({
      outcome: "committed",
      origin: "manual-auto",
      reasonCode: "exit-threshold",
    });
  });

  it("given a manual swap, when swap-log runs, then the entry has no reasonCode", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    await lab.swapper().swap("b");
    // When
    const [record] = await swapLogJson(lab);
    // Then
    expect(record).not.toHaveProperty("reasonCode");
  });

  it("given a journal written before the field existed, when it is listed, then it still parses and shows no reasonCode", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    await lab.swapper().swap("b");
    const [name] = await readdir(lab.paths.journalDir);
    const file = join(lab.paths.journalDir, name ?? "");
    const old = JSON.parse(await readFile(file, "utf8"));
    delete old.reasonCode;
    await writeFile(file, JSON.stringify(old));
    // When
    const records = await swapLogJson(lab);
    // Then
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: "committed", to: "b" });
    expect(records[0]).not.toHaveProperty("reasonCode");
  });
});
