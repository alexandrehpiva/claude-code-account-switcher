import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { ORIGIN_VALUES } from "../src/core/origin.js";
import { JournalKind, SwapOutcome } from "../src/swap/constants.js";
import { JournalStore } from "../src/swap/journal.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { createLabWithAAndB, type FictionalAccount, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const TWO_ACCOUNTS = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
];

async function ready(usage: { a: number; b: number }) {
  const lab = await setup(TWO_ACCOUNTS);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", usage.a);
  await seedUsage(lab, "b", usage.b);
  return { lab, commands };
}

async function journals(lab: Lab) {
  return new JournalStore(lab.paths.journalDir, lab.clock).list();
}

function originsOf(events: readonly Record<string, unknown>[], type: string): unknown[] {
  return events.filter((event) => event.type === type).map((event) => event.origin);
}

describe("origin of a swap: unattended runs", () => {
  it("given a blocked active account, when the scheduled run swaps, then every event and the journal say scheduled", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then
    expect(await activeId(lab)).toBe("b");
    const events = await readEvents(lab);
    // The scheduled run stays after the swap to confirm the new account soon, so it can decide more than once.
    expect(new Set(originsOf(events, "auto.decision"))).toEqual(new Set(["scheduled"]));
    expect(originsOf(events, "auto.swap").length).toBeGreaterThan(0);
    expect(new Set(originsOf(events, "auto.swap"))).toEqual(new Set(["scheduled"]));
    expect(new Set(originsOf(events, "auto.notify"))).toEqual(new Set(["scheduled"]));
    expect((await journals(lab)).map((record) => record.origin)).toEqual(["scheduled"]);
    expect(run.out.every((line) => line.includes("[scheduled]"))).toBe(true);
  });

  it("given a blocked active account, when the limit hook run swaps, then events, journal and log lines say limit-hook", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--limit-hit"]);
    // Then
    const events = await readEvents(lab);
    expect(new Set(originsOf(events, "auto.decision"))).toEqual(new Set(["limit-hook"]));
    expect(new Set(originsOf(events, "auto.swap"))).toEqual(new Set(["limit-hook"]));
    expect((await journals(lab)).map((record) => record.origin)).toEqual(["limit-hook"]);
    expect(run.out.every((line) => line.includes("[limit-hook]"))).toBe(true);
  });

  it("given a blocked active account, when cca auto is run by hand, then events, journal and log lines say manual-auto", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    const events = await readEvents(lab);
    expect(new Set(originsOf(events, "auto.decision"))).toEqual(new Set(["manual-auto"]));
    expect(new Set(originsOf(events, "auto.swap"))).toEqual(new Set(["manual-auto"]));
    expect((await journals(lab)).map((record) => record.origin)).toEqual(["manual-auto"]);
    expect(run.out.every((line) => line.includes("[manual-auto]"))).toBe(true);
  });

  it("given the interactive cca auto in a lab, when it applies a swap, then the decision, the swap event and the journal say manual-auto", async () => {
    // Given
    const { lab, commands } = await ready({ a: 100, b: 10 });
    // When
    await runCca(lab, commands, ["--measure", "--apply", "--recent-window-ms", "0"]);
    // Then
    const events = await readEvents(lab);
    expect(originsOf(events, "auto.decision")).toEqual(["manual-auto"]);
    expect(originsOf(events, "auto.swap")).toEqual(["manual-auto"]);
    expect((await journals(lab)).map((record) => record.origin)).toEqual(["manual-auto"]);
  });
});

describe("origin of a swap: outside cca", () => {
  it("given the user switching the slot outside cca, when an unattended run looks at the slot, then it records an event with origin external and no journal", async () => {
    // Given
    const { lab, commands } = await ready({ a: 20, b: 10 });
    await lab.seedSlot(lab.accounts.b as FictionalAccount, 5);
    // When
    await runCca(lab, commands, [...UNATTENDED, "--scheduled"]);
    // Then
    const external = (await readEvents(lab)).filter((event) => event.origin === "external");
    expect(external).toHaveLength(1);
    expect(external[0]).toMatchObject({
      type: "auto.swap",
      action: "detected",
      reason: "external-switch",
      applied: false,
    });
    expect(await journals(lab)).toEqual([]);
  });
});

describe("origin of a swap: manual commands", () => {
  const labs: Lab[] = [];
  afterEach(async () => {
    while (labs.length > 0) await labs.pop()?.cleanup();
  });

  async function swapLog(lab: Lab, json: boolean): Promise<string[]> {
    const out: string[] = [];
    const program = new Command("cca").exitOverride();
    registerSwapCommands(program, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: { out: (text) => out.push(text), err: () => undefined },
      setExitCode: () => undefined,
      keychainAccount: KEYCHAIN_ACCOUNT,
    });
    await program.parseAsync(json ? ["swap-log", "--json"] : ["swap-log"], { from: "user" });
    return out;
  }

  it("given a lab, when swap and swap --undo are run by hand, then both journals say manual-swap and swap-log shows it", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const swapper = lab.swapper();
    // When
    expect((await swapper.swap("b")).outcome).toBe(SwapOutcome.Committed);
    expect((await swapper.undo()).outcome).toBe(SwapOutcome.Committed);
    // Then
    const records = await journals(lab);
    expect(records.map((record) => [record.kind, record.origin])).toEqual([
      [JournalKind.Swap, "manual-swap"],
      [JournalKind.Undo, "manual-swap"],
    ]);
    const lines = await swapLog(lab, false);
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.includes("[manual-swap]"))).toBe(true);
    const parsed = JSON.parse((await swapLog(lab, true)).join("\n")) as { origin: string }[];
    expect(parsed.map((record) => record.origin)).toEqual(["manual-swap", "manual-swap"]);
  });

  it("given a journal file written by an older version without origin, when it is loaded and listed, then it still loads and swap-log marks it unknown", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await lab.swapper().swap("b");
    const [record] = await journals(lab);
    if (record === undefined) throw new Error("journal missing");
    const { origin: _origin, ...old } = record;
    await mkdir(lab.paths.journalDir, { recursive: true });
    await writeFile(join(lab.paths.journalDir, `${record.id}.json`), JSON.stringify(old));
    // When
    const [loaded] = await journals(lab);
    const lines = await swapLog(lab, false);
    // Then
    expect(loaded?.origin).toBeUndefined();
    expect(lines[0]).toContain("[unknown]");
    expect(
      JSON.parse(await readFile(join(lab.paths.journalDir, `${record.id}.json`), "utf8")),
    ).not.toHaveProperty("origin");
  });

  it("given the origin values, when they are listed, then there are exactly the eight documented ones", () => {
    // Given / When / Then
    expect([...ORIGIN_VALUES].sort()).toEqual(
      ["agent", "app", "client", "external", "limit-hook", "manual-auto", "manual-swap", "scheduled"].sort(),
    );
  });
});
