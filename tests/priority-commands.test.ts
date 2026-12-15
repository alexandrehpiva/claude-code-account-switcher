import { readFile, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { PriorityPhase, PriorityStore } from "../src/auto/priority-store.js";
import { registerPriorityCommands } from "../src/cli/priority-commands.js";
import { AppDriver, type AppLine } from "./app-support.js";
import { enable, FakeCommands, readEvents, setup, WORK_FOLDER } from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

const HOUR_MS = 3_600_000;
const THREE = [
  { id: "a", cls: "work" as const, label: "Conta A" },
  { id: "b", cls: "work" as const, label: "Conta B" },
  { id: "c", cls: "personal" as const, label: "Conta C" },
];

/** `withFile` false = no auto.json at all (the built-in default applies: automatic swap on). */
async function ready(withFile = true) {
  const lab = await setup(THREE);
  const commands = new FakeCommands();
  if (withFile) await enable(lab, commands);
  // The slot was written a while ago, as when no Claude Code session is refreshing the credential.
  const at = new Date(lab.clock.now().getTime() - 60_000);
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
  return { lab, commands };
}

async function runPriority(lab: Lab, commands: FakeCommands, args: string[], driver = new AppDriver()) {
  const program = new Command("cca").exitOverride();
  registerPriorityCommands(program, {
    platform: "macos",
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
    commandRunner: commands,
  });
  await program.parseAsync(["priority", ...args], { from: "user" });
  return driver;
}

const storeOf = (lab: Lab) => new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile);
const slotOf = async (lab: Lab) => (await lab.swapper().loadState()).activeAccountId;

describe("priority start", () => {
  it("given an account that is not in the slot, when started in the app mode, then it asks, swaps, records the end as now plus the duration and says so (P1)", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    const startedAt = lab.clock.now();
    // When
    await runPriority(lab, commands, ["start", "b", "--for", "05:00", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.action).toBe("priority-start");
    expect(question?.summary).toContain("Prioritize Conta B for 05:00");
    expect(question?.summary).toContain("takes the slot now");
    expect(await slotOf(lab)).toBe("b");
    const { priority } = await storeOf(lab).load();
    expect(priority?.until).toBe(new Date(startedAt.getTime() + 5 * HOUR_MS).toISOString());
    expect(priority).toMatchObject({ accountId: "b", phase: "holding", stopAtPercent: 100, origin: "app" });
    const result = driver.result() as {
      active: boolean;
      priority: { remainingSeconds: number; label: string };
      swap: { to: string };
    };
    expect(result.active).toBe(true);
    expect(result.priority).toMatchObject({ remainingSeconds: 18000, label: "Conta B" });
    expect(result.swap.to).toBe("b");
    const events = await readEvents(lab);
    expect(events.some((event) => event.type === "priority.started" && event.to === "b")).toBe(true);
    expect(events.some((event) => event.type === "app.action" && event.action === "priority-start")).toBe(
      true,
    );
    expect((await lab.swapper().listJournal()).at(-1)?.origin).toBe("app");
  });

  it("given the answer is a denial, when started in the app mode, then nothing changes and nothing is recorded", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver((question: AppLine) =>
      JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "deny" }),
    );
    // When
    await runPriority(lab, commands, ["start", "b", "--for", "05:00", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(await slotOf(lab)).toBe("a");
    expect((await storeOf(lab).load()).priority).toBeNull();
  });

  it("given the account already in the slot, when started, then no swap happens and the priority is holding", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", "01:30", "--json"], driver);
    // Then
    const body = JSON.parse(driver.printed.join("\n")) as { swap: unknown; priority: { phase: string } };
    expect(body.swap).toBeNull();
    expect(body.priority.phase).toBe("holding");
    expect((await lab.swapper().listJournal()).length).toBe(0);
  });

  it("given no auto.json (automatic swapping is on by default), when started, then the priority is accepted and no auto.json is written", async () => {
    // Given
    const { lab, commands } = await ready(false);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", "01:30", "--json"], driver);
    // Then
    expect(driver.error()).toBeUndefined();
    const body = JSON.parse(driver.printed.join("\n")) as { priority: { phase: string } };
    expect(body.priority.phase).toBe("holding");
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given automatic swapping turned off, when started, then it is not-authorized as well", async () => {
    // Given
    const { lab, commands } = await ready();
    const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
    await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...config, enabled: false }));
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "b", "--for", "05:00", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-authorized");
  });

  it.each([
    ["00:14", "invalid-value"],
    ["72:01", "invalid-value"],
    ["5h", "invalid-value"],
    ["05:60", "invalid-value"],
    ["", "invalid-value"],
  ])("given --for %s, when started, then it is %s and nothing happens", async (text, code) => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "b", "--for", text, "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe(code);
    expect(await slotOf(lab)).toBe("a");
    expect((await storeOf(lab).load()).priority).toBeNull();
  });

  it.each(["00:15", "72:00"])("given the limit --for %s, when started, then it is accepted", async (text) => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", text, "--json"], driver);
    // Then
    expect(driver.error()).toBeUndefined();
    expect((await storeOf(lab).load()).priority).not.toBeNull();
  });

  it.each(["0", "101", "abc"])("given --stop-at %s, when started, then it is invalid-value", async (text) => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", "01:00", "--stop-at", text, "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
  });

  it("given --stop-at 99, when started, then the priority keeps it", async () => {
    // Given
    const { lab, commands } = await ready();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", "01:00", "--stop-at", "99", "--json"]);
    // Then
    expect((await storeOf(lab).load()).priority?.stopAtPercent).toBe(99);
  });

  it("given an unknown account or one outside the vault, when started, then it names the code", async () => {
    // Given
    const { lab, commands } = await ready();
    const swapStore = await import("../src/swap/state-store.js");
    const state = new swapStore.SwapStateStore(swapStore.swapStatePath(lab.paths));
    const current = await state.load();
    const { b: _gone, ...rest } = current.accounts;
    await state.save({ ...current, accounts: rest });
    const unknown = new AppDriver();
    const noLogin = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "zzz", "--for", "01:00", "--json"], unknown);
    await runPriority(lab, commands, ["start", "b", "--for", "01:00", "--json"], noLogin);
    // Then
    expect(unknown.error()?.code).toBe("unknown-account");
    expect(noLogin.error()?.code).toBe("no-login");
  });

  it("given a priority already running, when another starts, then the summary says it replaces it and the first ends as replaced (P10)", async () => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "a", "--for", "04:00", "--json"]);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "b", "--for", "02:00", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.summary).toContain("This replaces the priority of Conta A (04:00 left)");
    expect((driver.result() as { replaced: string }).replaced).toBe("a");
    expect((await storeOf(lab).load()).priority?.accountId).toBe("b");
    expect(await storeOf(lab).lastEnd()).toMatchObject({ accountId: "a", reason: "replaced" });
    const ended = (await readEvents(lab)).filter((event) => event.type === "priority.ended");
    expect(ended.at(-1)).toMatchObject({ reason: "replaced" });
  });

  it("given a folder the policy denies to the account, when started and confirmed, then no swap happens and the priority waits with the folder (P9)", async () => {
    // Given
    const { lab, commands } = await ready();
    commands.openWorkSession(WORK_FOLDER);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "c", "--for", "03:00", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.summary).toContain("the priority waits");
    expect(await slotOf(lab)).toBe("a");
    const { priority } = await storeOf(lab).load();
    expect(priority).toMatchObject({ phase: PriorityPhase.Waiting, waiting: { kind: "folder" } });
    const result = driver.result() as {
      swap: unknown;
      priority: { waiting: { kind: string; detail: string } };
    };
    expect(result.swap).toBeNull();
    expect(result.priority.waiting.detail).toContain("policy");
  });

  it("given a swap that the slot refuses for a recent write, when started, then the envelope says recent-write and nothing is recorded", async () => {
    // Given
    const { lab, commands } = await ready();
    await lab.seedSlot(
      lab.accounts.a ??
        (() => {
          throw new Error("missing");
        })(),
      2,
    );
    const now = new Date();
    await utimes(lab.slotJson, now, now);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "b", "--for", "02:00", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("recent-write");
    expect((await storeOf(lab).load()).priority).toBeNull();
  });

  it("given the terminal without --json, when started for the active account, then it prints human lines", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["start", "a", "--for", "02:00"], driver);
    // Then
    expect(driver.printed[0]).toBe("Priority started.");
    expect(driver.printed.some((line) => line.startsWith("Priority of Conta A: holding."))).toBe(true);
  });
});

describe("priority stop, extend and status", () => {
  it("given a priority in force, when stopped, then it ends as cancelled, asks nothing and never swaps back", async () => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "b", "--for", "02:00", "--json"]);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["stop", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).not.toContain("confirm-required");
    expect(await slotOf(lab)).toBe("b");
    expect((await storeOf(lab).load()).priority).toBeNull();
    expect(await storeOf(lab).lastEnd()).toMatchObject({ accountId: "b", reason: "cancelled" });
    expect((driver.result() as { ended: { reason: string }; active: boolean }).ended.reason).toBe(
      "cancelled",
    );
    expect((await lab.swapper().listJournal()).length).toBe(1);
  });

  it("given no priority, when stopped, then it says nothing was running and is not an error", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["stop", "--json"], driver);
    // Then
    expect(driver.exitCode).toBe(0);
    expect(JSON.parse(driver.printed.join("\n"))).toMatchObject({ active: false, ended: null });
  });

  it("given a priority, when extended by 01:00, then the end moves exactly one hour later", async () => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "a", "--for", "02:00", "--json"]);
    const before = (await storeOf(lab).load()).priority?.until ?? "";
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["extend", "--by", "01:00", "--json"], driver);
    // Then
    expect((await storeOf(lab).load()).priority?.until).toBe(
      new Date(Date.parse(before) + HOUR_MS).toISOString(),
    );
    expect(driver.exitCode).toBe(0);
  });

  it("given a priority ending in 71 h, when extended by 02:00, then it is refused: the end cannot pass 72 h from now", async () => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "a", "--for", "71:00", "--json"]);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["extend", "--by", "02:00", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
    // And exactly 1 hour is still allowed
    const ok = new AppDriver();
    await runPriority(lab, commands, ["extend", "--by", "01:00", "--json"], ok);
    expect(ok.error()).toBeUndefined();
  });

  it.each([
    ["00:00", "invalid-value"],
    ["x", "invalid-value"],
  ])("given --by %s, when extended, then it is %s", async (text, code) => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "a", "--for", "02:00", "--json"]);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["extend", "--by", text, "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe(code);
  });

  it("given no priority, when extended, then it fails with a plain message", async () => {
    // Given
    const { lab, commands } = await ready();
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["extend", "--by", "01:00", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("failed");
  });

  it("given a priority and another account whose week is about to expire, when asking the status, then the answer follows the contract and names that account (W9)", async () => {
    // Given
    const { lab, commands } = await ready();
    await runPriority(lab, commands, ["start", "a", "--for", "05:00", "--json"]);
    const { UsageCache } = await import("../src/meter/usage-cache.js");
    const now = lab.clock.now();
    const sample = (id: string, five: number, week: number, weekResetHours: number) => ({
      accountId: id,
      measuredAt: now.toISOString(),
      source: "fixture" as const,
      fiveHourPercent: five,
      fiveHourResetsAt: new Date(now.getTime() + 3 * HOUR_MS).toISOString(),
      weeklyPercent: week,
      weeklyResetsAt: new Date(now.getTime() + weekResetHours * HOUR_MS).toISOString(),
      blocked: false,
    });
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock, 3_600_000).store([
      sample("a", 20, 30, 120),
      sample("b", 10, 60, 6),
    ]);
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["status", "--json"], driver);
    // Then
    const body = JSON.parse(driver.printed.join("\n")) as Record<string, unknown>;
    expect(body).toMatchObject({
      version: 1,
      active: true,
      lastEnd: null,
      priority: {
        accountId: "a",
        label: "Conta A",
        phase: "holding",
        stopAtPercent: 100,
        waiting: null,
        relayingTo: null,
        returnAt: null,
        remainingSeconds: 18000,
      },
      expiringElsewhere: { accountId: "b", weekLeftPercent: 40 },
    });
  });

  it("given no priority, when asking the status, then it is inactive with nulls and says so in plain text", async () => {
    // Given
    const { lab, commands } = await ready();
    const json = new AppDriver();
    const text = new AppDriver();
    // When
    await runPriority(lab, commands, ["status", "--json"], json);
    await runPriority(lab, commands, ["status"], text);
    // Then
    expect(JSON.parse(json.printed.join("\n"))).toEqual({
      version: 1,
      active: false,
      priority: null,
      lastEnd: null,
      expiringElsewhere: null,
    });
    expect(text.printed).toEqual(["No priority is running."]);
  });

  it("given an invalid priority file, when asking the status, then it reads as no priority", async () => {
    // Given
    const { lab, commands } = await ready();
    await writeFile(lab.paths.priorityFile, "{broken");
    const driver = new AppDriver();
    // When
    await runPriority(lab, commands, ["status", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join("\n"))).toMatchObject({ active: false, priority: null });
  });
});
