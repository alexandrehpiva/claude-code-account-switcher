import { readFile, rm, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { RegistryStore } from "../src/registry/store.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

const SESSION = "00000000-0000-4000-8000-000000000001";

/** a active in the slot, b parked with a stale vault copy while its own folder holds a newer login of the same account. */
async function labWithStaleCopy(options: { folderLogin: boolean } = { folderLogin: true }) {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...config, alarmSessionId: SESSION }));
  const folder = await lab.seedFolder(lab.accounts.b as Lab["accounts"][string], 2);
  if (!options.folderLogin) await rm(`${folder}/.claude.json`);
  const registry = new RegistryStore(lab.paths.registryFile);
  const loaded = await registry.load();
  await registry.save(
    loaded.accounts.map((account) => (account.id === "b" ? { ...account, configDir: folder } : account)),
  );
  const states = new SwapStateStore(swapStatePath(lab.paths));
  const state = await states.load();
  const entry = state.accounts.b;
  if (entry === undefined) throw new Error("b is not in the vault");
  await states.save({ ...state, accounts: { ...state.accounts, b: { ...entry, vaultObsolete: true } } });
  return { lab, commands, folder };
}

const alarms = (commands: FakeCommands) =>
  commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("question"));

describe("a stale vault copy of a free account", () => {
  it("given the active account near its exit and a parked account with a stale copy but a valid, measured folder, when it runs, then it heals the copy and swaps to it", async () => {
    // Given
    const { lab, commands } = await labWithStaleCopy();
    await seedUsage(lab, "a", 92, 20);
    await seedUsage(lab, "b", 0, 62);

    // When
    const run = await runCca(lab, commands, UNATTENDED);

    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(2));
    const events = await readEvents(lab);
    expect(events.some((event) => event.reason === "vault-copy-healed" && event.to === "b")).toBe(true);
    expect(alarms(commands)).toHaveLength(0);
  });

  it("given the active account far from its exit, when it runs, then the stale copy is left alone (no second holder of the token yet)", async () => {
    // Given
    const { lab, commands } = await labWithStaleCopy();
    await seedUsage(lab, "a", 20, 20);
    await seedUsage(lab, "b", 0, 62);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    expect((await readEvents(lab)).some((event) => event.reason === "vault-copy-healed")).toBe(false);
  });

  it("given the folder cannot prove the login, when the active account is past the threshold, then the alarm names the free account, why and the command to fix it", async () => {
    // Given
    const { lab, commands } = await labWithStaleCopy({ folderLogin: false });
    await seedUsage(lab, "a", 92, 20);
    await seedUsage(lab, "b", 0, 62);

    // When
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);

    // Then: told once, and the alarm is specific
    expect(await activeId(lab)).toBe("a");
    const sent = alarms(commands);
    expect(sent).toHaveLength(1);
    const text = sent[0]?.input ?? "";
    expect(text).toContain("A FREE account was not used");
    expect(text).toContain("b has 38% real headroom measured");
    expect(text).toContain("vault copy may be stale");
    expect(text).toContain("cca vault login b --replace");
  });
});
