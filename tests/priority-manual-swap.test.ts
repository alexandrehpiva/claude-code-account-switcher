import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { PriorityPhase, type PriorityState, PriorityStore } from "../src/auto/priority-store.js";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { Origin } from "../src/core/origin.js";
import { AppDriver } from "./app-support.js";
import { enable, FakeCommands, readEvents, setup } from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

const HOUR_MS = 3_600_000;
const TWO = [
  { id: "a", cls: "work" as const, label: "Conta A" },
  { id: "b", cls: "work" as const, label: "Conta B" },
];

async function ready() {
  const lab = await setup(TWO);
  await enable(lab, new FakeCommands());
  const at = new Date(lab.clock.now().getTime() - 60_000);
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
  return lab;
}

async function priorityOn(lab: Lab, accountId: string, hoursLeft = 3): Promise<PriorityStore> {
  const now = lab.clock.now();
  const state: PriorityState = {
    accountId,
    startedAt: new Date(now.getTime() - HOUR_MS).toISOString(),
    until: new Date(now.getTime() + hoursLeft * HOUR_MS).toISOString(),
    stopAtPercent: 100,
    phase: PriorityPhase.Holding,
    phaseSince: now.toISOString(),
    waiting: null,
    relayingTo: null,
    returnAt: null,
    origin: Origin.App,
  };
  const store = new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile);
  await store.start(state, now);
  return store;
}

async function runSwap(lab: Lab, args: string[], driver = new AppDriver()) {
  const program = new Command("cca").exitOverride();
  registerSwapCommands(program, {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
    appMinRecentWindowMs: 0,
  });
  await program.parseAsync([...args, "--recent-window-ms", "0"], { from: "user" });
  return driver;
}

describe("a manual swap ends the priority", () => {
  it("given a priority on A, when the app swaps to B, then the confirmation says it ends the priority and it ends as manual-swap", async () => {
    // Given
    const lab = await ready();
    const store = await priorityOn(lab, "a", 3);
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.summary).toBe(
      "Switch the default Claude Code login from Conta A to Conta B. This ends the priority of Conta A (03:00 left).",
    );
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    expect((await store.load()).priority).toBeNull();
    expect(await store.lastEnd()).toMatchObject({ accountId: "a", reason: "manual-swap" });
    const ended = (await readEvents(lab)).filter((event) => event.type === "priority.ended");
    expect(ended.at(-1)).toMatchObject({ reason: "manual-swap", origin: "app" });
  });

  it("given a priority on A, when the terminal swaps to B, then it prints that the priority ended", async () => {
    // Given
    const lab = await ready();
    const store = await priorityOn(lab, "a");
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b"], driver);
    // Then
    expect(driver.printed).toContain("This ended the priority of a.");
    expect((await store.load()).priority).toBeNull();
    expect(await store.lastEnd()).toMatchObject({ reason: "manual-swap" });
  });

  it("given a priority on B waiting, when the owner swaps to B by hand, then the priority stays and the summary does not mention an end", async () => {
    // Given
    const lab = await ready();
    const store = await priorityOn(lab, "b");
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.summary).not.toContain("priority");
    expect((await store.load()).priority?.accountId).toBe("b");
  });

  it("given a priority and a swap that is only planned (--dry-run), when it runs, then the priority is untouched", async () => {
    // Given
    const lab = await ready();
    const store = await priorityOn(lab, "a");
    // When
    await runSwap(lab, ["swap", "b", "--dry-run"]);
    // Then
    expect((await store.load()).priority?.accountId).toBe("a");
  });

  it("given a priority on B and the last swap A to B, when the owner undoes it, then the priority ends as manual-swap and the confirmation says so", async () => {
    // Given
    const lab = await ready();
    await runSwap(lab, ["swap", "b"]);
    const store = await priorityOn(lab, "b", 2);
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--undo", "--events", "jsonl"], driver);
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.summary).toContain("This ends the priority of Conta B (02:00 left).");
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
    expect(await store.lastEnd()).toMatchObject({ accountId: "b", reason: "manual-swap" });
  });

  it("given a priority and a denied confirmation, when the app asks to swap, then the priority is untouched", async () => {
    // Given
    const lab = await ready();
    const store = await priorityOn(lab, "a");
    const driver = new AppDriver((question) =>
      JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "deny" }),
    );
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect((await store.load()).priority?.accountId).toBe("a");
  });
});
