import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerPriorityCommands } from "../src/cli/priority-commands.js";
import { AppDriver } from "./app-support.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  runCommand,
  seedUsage,
  setup,
  UNATTENDED,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

const NOTIFY_ONLY = JSON.stringify({ version: 1, notifyOnly: true });

async function overThreshold(options: { readonly notifyOnly: boolean }) {
  const lab = await setup(WORK_A_B_PERSONAL_C);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", 95);
  await seedUsage(lab, "b", 5);
  await seedUsage(lab, "c", 40);
  if (options.notifyOnly) await writeFile(lab.paths.autoModesFile, NOTIFY_ONLY);
  return { lab, commands };
}

const decisions = async (lab: Lab) =>
  (await readEvents(lab)).filter((event) => event.type === "auto.decision");

describe("notifyOnly: decide as always, tell instead of swapping", () => {
  it("given the threshold is exceeded and notifyOnly is off, when the job runs, then it swaps (the control)", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: false });

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given the same state and notifyOnly on, when the job runs, then nothing is swapped, the event says applied=false and one notice says where and why", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: true });

    // When
    const run = await runCca(lab, commands, UNATTENDED);

    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(await lab.swapper().listJournal()).toHaveLength(0);
    expect(await decisions(lab)).toEqual([
      expect.objectContaining({
        action: "swap",
        reason: "exit-threshold",
        from: "a",
        to: "b",
        applied: false,
      }),
    ]);
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("Would swap to Work B");
    expect(commands.messages[0]).toContain("nothing was swapped");
    expect(commands.messages[0]).toContain("reached 95%");
  });

  it("given the same decision on the next runs, when the job runs again, then there is no second notice and no second event", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: true });
    await runCca(lab, commands, UNATTENDED);

    // When
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(commands.messages).toHaveLength(1);
    expect(await decisions(lab)).toHaveLength(1);
    expect(await activeId(lab)).toBe("a");
  });

  it("given the decision changes to another destination, when the job runs, then the new decision is told", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: true });
    await runCca(lab, commands, UNATTENDED);
    await seedUsage(lab, "b", 99);
    await seedUsage(lab, "c", 10);
    lab.clock.advance(20 * 60_000);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(commands.messages).toHaveLength(2);
    expect(commands.messages[1]).toContain("Would swap to Personal (Pro)");
  });

  it("given any other swap reason (here the active account is blocked), when notifyOnly is on, then it is held the same way", async () => {
    // Given: the active account is blocked, which is the most urgent exit there is
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 5);
    await seedUsage(lab, "c", 40);
    await writeFile(lab.paths.autoModesFile, NOTIFY_ONLY);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    expect(commands.messages).toHaveLength(1);
  });

  it("given notifyOnly on and an exit due, when cca limit-hit runs, then it answers swap with swapped=false and says notify-only, not another run", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: true });

    // When
    const run = await runCommand(lab, commands, ["limit-hit", "--json"]);

    // Then
    const answer = JSON.parse(run.out.join(""));
    expect(run.exitCode).toBe(0);
    expect(answer).toMatchObject({ action: "swap", swapped: false, to: "b", notifyOnly: true });
    expect(answer.message).toContain("notify-only is on");
    expect(answer.message).not.toContain("another run");
    expect(await activeId(lab)).toBe("a");
  });

  it("given a decision to keep, when notifyOnly is on, then it behaves as always and sends nothing", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 30);
    await seedUsage(lab, "b", 5);
    await seedUsage(lab, "c", 5);
    await writeFile(lab.paths.autoModesFile, NOTIFY_ONLY);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(commands.messages).toEqual([]);
    expect((await decisions(lab))[0]).toMatchObject({ action: "keep", applied: false });
  });

  it("given swapping paused by the guard, when notifyOnly is on, then nothing changes: no notice, the paused event as always", async () => {
    // Given
    const { lab, commands } = await overThreshold({ notifyOnly: true });
    const { GuardStateStore, emptyGuardState } = await import("../src/guard/guard-state.js");
    await new GuardStateStore(lab.paths.guardStateFile).save({
      ...emptyGuardState(),
      paused: {
        at: lab.clock.now().toISOString(),
        version: "2.1.400",
        reason: "mark-missing",
        detail: "marks missing: test",
      },
    });

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(commands.messages).toEqual([]);
    expect((await readEvents(lab)).find((event) => event.action === "paused")).toMatchObject({
      reason: "guard-paused",
    });
  });
});

describe("priority start with notifyOnly on", () => {
  it("given notifyOnly on, when the owner starts a priority on another account, then it still swaps", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await writeFile(lab.paths.autoModesFile, NOTIFY_ONLY);
    const at = new Date(lab.clock.now().getTime() - 60_000);
    await utimes(lab.slotJson, at, at);
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      await utimes(join(lab.paths.labKeychainDir, file), at, at);
    }
    const driver = new AppDriver();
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

    // When
    await program.parseAsync(["priority", "start", "b", "--for", "01:00", "--events", "jsonl"], {
      from: "user",
    });

    // Then
    expect(await activeId(lab)).toBe("b");
  });
});
