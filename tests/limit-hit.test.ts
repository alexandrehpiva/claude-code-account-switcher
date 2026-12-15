import { readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { JournalStore } from "../src/swap/journal.js";
import { StalledSessionStore } from "../src/wake/stalled-sessions.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCommand,
  seedUsage,
  setup,
} from "./auto-unattended-support.js";
import { listFiles } from "./swap-helpers.js";
import { FakeLauncher, FakeNotifier } from "./wake-support.js";

const TWO_ACCOUNTS = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
];

/** `withFile` false = no auto.json at all (the built-in default applies: automatic swap on). */
async function ready(usage: { a: number; b: number }, withFile = true) {
  const lab = await setup(TWO_ACCOUNTS);
  const commands = new FakeCommands();
  if (withFile) await enable(lab, commands);
  await seedUsage(lab, "a", usage.a);
  await seedUsage(lab, "b", usage.b);
  // The slot was written a while ago, as in real life when no Claude Code session is refreshing the credential.
  const at = new Date(lab.clock.now().getTime() - 60_000);
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
  const sleep = async (ms: number): Promise<void> => lab.clock.advance(ms);
  return { lab, commands, deps: { notifier: new FakeNotifier(), wakeLauncher: new FakeLauncher(), sleep } };
}

describe("cca limit-hit: the call a client makes after a limit error", () => {
  it("given auto-swap turned off by auto disable, when a client asks, then it answers disabled with exit 2 and swaps nothing", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 10 });
    await runCommand(lab, commands, ["auto", "disable"], deps);
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"], deps);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.out).toHaveLength(1);
    const answer = JSON.parse(run.out[0] ?? "");
    expect(answer).toMatchObject({
      version: 1,
      action: "disabled",
      swapped: false,
      from: null,
      to: null,
      activeAccountId: "a",
      firstReturnAt: null,
    });
    expect(typeof answer.message).toBe("string");
    expect(await activeId(lab)).toBe("a");
  });

  it("given no auto.json (on by default), when a client asks, then it swaps as if it were enabled and writes no auto.json", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 10 }, false);
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.out[0] ?? "")).toMatchObject({ action: "swap", swapped: true, to: "b" });
    expect(await activeId(lab)).toBe("b");
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given a blocked active account and a candidate with room, when a client asks, then it swaps, answers one JSON line with exit 0 and the origin is client everywhere", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(run.out[0]).not.toContain("\n");
    const answer = JSON.parse(run.out[0] ?? "");
    expect(answer).toMatchObject({
      version: 1,
      action: "swap",
      swapped: true,
      from: "a",
      to: "b",
      activeAccountId: "b",
      firstReturnAt: null,
    });
    expect(Object.keys(answer).sort()).toEqual(
      [
        "action",
        "activeAccountId",
        "firstReturnAt",
        "from",
        "message",
        "reason",
        "swapped",
        "to",
        "version",
      ].sort(),
    );
    expect(await activeId(lab)).toBe("b");
    const events = await readEvents(lab);
    const origins = events
      .filter((event) => event.type === "auto.decision" || event.type === "auto.swap")
      .map((event) => event.origin);
    expect(origins.length).toBeGreaterThan(0);
    expect(new Set(origins)).toEqual(new Set(["client"]));
    const journals = await new JournalStore(lab.paths.journalDir, lab.clock).list();
    expect(journals.map((record) => record.origin)).toEqual(["client"]);
  });

  it("given every account blocked, when a client asks, then it answers wait with exit 0 and when the first one returns", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 100 });
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    const answer = JSON.parse(run.out[0] ?? "");
    expect(answer).toMatchObject({ version: 1, action: "wait", swapped: false, activeAccountId: "a" });
    expect(typeof answer.firstReturnAt).toBe("string");
    expect(new Date(answer.firstReturnAt).toISOString()).toBe(answer.firstReturnAt);
    expect(await activeId(lab)).toBe("a");
  });

  it("given an active account with room, when a client asks, then it keeps it and says so with exit 0", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 10, b: 10 });
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.out[0] ?? "")).toMatchObject({
      action: "keep",
      swapped: false,
      activeAccountId: "a",
    });
  });

  it("given --session, when a client asks, then the session is on record as stopped with its id and folder only", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 10, b: 10 });
    // When
    await runCommand(lab, commands, ["limit-hit", "--json", "--session", "sess-123"], deps);
    // Then
    const sessions = await new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock).list();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      sessionId: "sess-123",
      cwd: lab.root,
      transcriptPath: null,
      wokenAt: null,
    });
  });

  it("given no --json, when a client asks, then it prints one short sentence", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCommand(lab, commands, ["limit-hit"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(run.out[0]).toContain("Swapped");
    expect(run.out[0]).not.toContain("\n");
  });

  it("given any outcome, when a client asks, then neither the output nor the events carry a secret or identity", async () => {
    // Given
    const { lab, commands, deps } = await ready({ a: 100, b: 10 });
    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json", "--session", "sess-9"], deps);
    // Then
    const seen = [...run.out, ...run.err, JSON.stringify(await readEvents(lab))].join("\n");
    for (const id of ["a", "b"]) {
      for (const generation of [1, 2]) {
        for (const secret of lab.accounts[id]?.secrets(generation) ?? []) expect(seen).not.toContain(secret);
      }
    }
  });
});
