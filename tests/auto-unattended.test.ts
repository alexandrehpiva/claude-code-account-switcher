import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { autoConfigSchema } from "../src/auto/auto-config.js";
import { discoverOpenFolders } from "../src/auto/open-folders.js";
import type { AutoCliDeps } from "../src/cli/auto-commands.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import { HotSwapper } from "../src/swap/swapper.js";
import {
  activeId,
  enable,
  enableWaiting,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
  WORK_A_B_PERSONAL_C,
  WORK_FOLDER,
} from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

async function writeCustomNotify(lab: Lab, command: string[]): Promise<void> {
  const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...raw, notify: { command } }), { mode: 0o600 });
}

describe("unattended auto-swap: decision rule", () => {
  it("given the threshold reached and two candidates with the same headroom and expiry, when it runs, then it swaps to the preferred class and notifies", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 40, 91);
    await seedUsage(lab, "b", 0);
    await seedUsage(lab, "c", 0);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(commands.messages).toEqual([
      "Swapped the Claude Code account: left Work A (mail), 91% of the week used; entered Work B, 0% used. Open conversations carry on; the next message already goes out through the new account. To go back: cca swap --undo.",
    ]);
    const wa = commands.calls.filter((call) => call.command === WA_PATH);
    expect(wa.map((call) => call.args)).toEqual([
      ["--version"],
      ["status", "--json"],
      ["notify", "--help"],
      ["notify", "--kind", "final_report", "--source", "cca", "--text", "-"],
    ]);
    expect(JSON.stringify(wa.map((call) => call.args))).not.toContain("Swapped");
    const events = await readEvents(lab);
    expect(events.map((event) => event.type)).toEqual([
      "auto.decision",
      "auto.swap",
      "auto.notify",
      "wake.run",
    ]);
    expect(events[2]).toMatchObject({ action: "sent", channel: "whatsapp" });
  });

  it("given two candidates of the same class, when it runs, then the one with more headroom wins", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
      { id: "d", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 50);
    await seedUsage(lab, "d", 20);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("d");
  });

  it("given the minimum interval, when the active account passes the threshold again right after a swap, then it swaps anyway (an exit at the threshold is urgent)", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    await runCca(lab, commands, UNATTENDED);
    expect(await activeId(lab)).toBe("b");
    // When: 10 min later, B at 95% and A with headroom
    // (the history is cleared: a jump from 10% to 95% in 10 min would be an urgent projection, tested on its own)
    lab.clock.advance(10 * 60_000);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 95);
    await rmCache(lab);
    await rm(lab.paths.usageHistoryFile, { force: true });
    await runCca(lab, commands, UNATTENDED);
    // Then: swaps despite the interval, because it is at the threshold
    expect(await activeId(lab)).toBe("a");
    const swapped = (await readEvents(lab)).filter((event) => event.type === "auto.decision").at(-1);
    expect(swapped).toMatchObject({ reason: "exit-threshold", action: "swap" });
  });

  it("given the active account blocked within the interval, when it runs, then it swaps", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 10);
    await new (await import("../src/auto/auto-state.js")).AutoStateStore(lab.paths.autoStateFile).save({
      version: 1,
      lastSwapAt: lab.clock.now().toISOString(),
      noCandidateKey: null,
      failureKey: null,
    });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("given a personal active account and the preferred one with plenty of headroom, when it runs, then it goes back to the preferred one; without plenty of headroom, it stays", async () => {
    // Given: personal account C active
    const lab = await setup([
      { id: "c", cls: "personal", label: "Pessoal (Pro)" },
      { id: "a", cls: "work", label: "Work A (mail)" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "c", 30);
    await seedUsage(lab, "a", 75); // 75 > 90 - 20: still without plenty of headroom
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("c");
    // When: the preferred one drops to 60%
    await seedUsage(lab, "a", 60);
    await rmCache(lab);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    expect(commands.messages[0]).toContain("entered Work A (mail), 60% used");
  });

  it("given a claude session open in a work folder, when the active account overflows and only the personal one has headroom, then it does not swap; without a session, it swaps", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
      { id: "c", cls: "personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 96);
    await seedUsage(lab, "c", 5);
    commands.openWorkSession(WORK_FOLDER);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
    expect(commands.calls.some((call) => call.command === "lsof" && call.args.includes("200"))).toBe(true);
    // When: the session closes
    commands.psOutput = "";
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("c");
  });

  it("given the blocked account with a stale vault copy that comes back before the others, when none has headroom, then the notification names it as the first to come back", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
      { id: "c", cls: "work", label: "Account C" },
    ]);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    await seedUsage(lab, "a", 100, undefined, 1798588800 + 172_800);
    await seedUsage(lab, "b", 100, undefined, 1798588800);
    await seedUsage(lab, "c", 100, undefined, 1798588800 + 86_400);
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("account b missing from the state");
    await store.save({ ...state, accounts: { ...state.accounts, b: { ...entry, vaultObsolete: true } } });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("The first to come back is Work B");
  });

  it("given no account below the threshold and another lighter one still responding, when it runs, then it swaps to the lighter one", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 98);
    await seedUsage(lab, "b", 93);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("entered Work B, 93% used");
  });

  it("given all accounts blocked, when it runs several times, then it notifies only once and says when the first one comes back", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 100);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("No Claude Code account has headroom: Work A, Work B");
    expect(commands.messages[0]).toContain("The first to come back is");
    expect(await activeId(lab)).toBe("a");
  });

  it("given an unmeasured candidate, when the active account overflows, then it is not a candidate", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
  });

  it("given the only candidate with a stale vault copy (token refreshed elsewhere), when the active account overflows, then it does not swap to it", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("account b missing from the state");
    await store.save({ ...state, accounts: { ...state.accounts, b: { ...entry, vaultObsolete: true } } });
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
  });
});

describe("unattended auto-swap: authorization", () => {
  it("given no auto.json (automatic swap is on by default), when it runs --apply --unattended, then it swaps and writes no auto.json", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given auto.json turned off by disable, when it runs, then it refuses", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await runCca(lab, commands, ["disable"]);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
  });

  it("given the real slot with auto.json turned on, when it runs --apply --unattended without --live or a terminal, then it swaps without asking for confirmation", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => false,
    };
    await runCca(lab, commands, ["enable"], real);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED, real);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
  });

  it("given the real slot without --unattended, when it runs --apply without --live, then it keeps refusing (previous behaviour)", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    await runCca(lab, commands, ["enable"], real);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, ["--apply", "--recent-window-ms", "0"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
  });

  it("given enable, config and disable, when it runs, then auto.json is 0600 and reflects the switches", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    await enable(lab, commands, ["--threshold", "85"]);
    // Then
    const saved = autoConfigSchema.parse(JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")));
    expect(saved).toMatchObject({
      enabled: true,
      unattended: true,
      authorizedBy: "test",
      thresholdPercent: 85,
      minMinutesBetweenSwaps: 30,
      preferClass: "work",
      returnMarginPercent: 20,
      notify: null,
    });
    expect((await stat(lab.paths.autoConfigFile)).mode & 0o777).toBe(0o600);
    const shown = await runCca(lab, commands, ["config"]);
    expect(shown.out.join("\n")).toContain("On: yes");
    await runCca(lab, commands, ["disable"]);
    const off = autoConfigSchema.parse(JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")));
    expect(off).toMatchObject({ enabled: false, unattended: false, thresholdPercent: 85 });
  });
});

describe("unattended auto-swap: notification and secrets", () => {
  it("given wa failing to send, when the swap happens, then the swap stays and the event records the fallback channel", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    commands.failWa = true;
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({ action: "fallback", channel: "fallback" });
    expect(run.out.join("\n")).toContain(
      "Notification (not sent through WhatsApp): Swapped the Claude Code account",
    );
  });

  it("given wa not installed, when the swap happens, then nothing calls wa and the fallback handles the message", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED, { resolveExecutable: async () => null });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(commands.calls.filter((call) => call.command === WA_PATH)).toEqual([]);
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({ action: "fallback", channel: "fallback" });
    expect(run.exitCode).toBe(0);
  });

  it("given wa not connected, when the swap happens, then no message is sent and the fallback handles it", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    commands.waStatus = '{"state":"awaiting_login"}';
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toEqual([]);
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({ action: "fallback" });
  });

  it("given the fallback handling a situation notice, when the same situation repeats, then it is not notified again", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    commands.waStatus = '{"state":"stopped"}';
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 100);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    const notifies = (await readEvents(lab)).filter((event) => event.type === "auto.notify");
    expect(notifies).toHaveLength(1);
    expect(notifies[0]).toMatchObject({ action: "fallback" });
  });

  it("given a custom notify.command whose program fails, when the swap happens, then the swap stays and the event records the failure", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await writeCustomNotify(lab, ["my-notifier", "--stdin"]);
    commands.failCustom = true;
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({
      action: "failed",
      message: "failed to send the notification; the swap was kept",
    });
    expect(notify).not.toHaveProperty("channel");
  });

  it("given an old auto.json with notify.command, when the swap happens, then the custom command gets the text on stdin and wa is not used", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await writeCustomNotify(lab, ["my-notifier", "--stdin"]);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    const custom = commands.calls.filter((call) => call.command === "my-notifier");
    expect(custom).toHaveLength(1);
    expect(custom[0]?.args).toEqual(["--stdin"]);
    expect(custom[0]?.input).toContain("Swapped the Claude Code account");
    expect(commands.calls.some((call) => call.command === WA_PATH)).toBe(false);
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({ action: "sent", channel: "command" });
  });

  it("given enable and config, when they run, then the notification line describes the automatic WhatsApp channel and --notify-to is gone", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const silenced = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const enabled = await runCca(lab, commands, ["enable", "--notify-to", "x"]).catch(
      (error: unknown) => error,
    );
    silenced.mockRestore();
    await enable(lab, commands);
    const shown = await runCca(lab, commands, ["config"]);
    await writeCustomNotify(lab, ["my-notifier", "--stdin"]);
    const custom = await runCca(lab, commands, ["config"]);
    // Then
    expect(enabled).toBeInstanceOf(Error);
    expect(shown.out.join("\n")).toContain(
      "Notification: WhatsApp Agent Assistant when it is installed, fallback terminal/log",
    );
    expect(custom.out.join("\n")).toContain("Notification: custom command my-notifier --stdin");
  });

  it("given a swap that fails and restores, when it runs, then it notifies the failure once", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    const failing: Partial<AutoCliDeps> = {
      createSwapper: (config) =>
        new HotSwapper({
          ...config,
          hooks: {
            beforeStep: (step) => {
              if (step === "verify") throw new Error("injected failure");
            },
          },
        }),
    };
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const first = await runCca(lab, commands, UNATTENDED, failing);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED, failing);
    // Then
    expect(first.exitCode).toBe(1);
    expect(await activeId(lab)).toBe("a");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain(
      "the swap failed and the previous state was restored; still Work A",
    );
  });

  it("given a complete swap with a notification, when it scans events, output, notification and state, then there is no secret or email", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    const files = [lab.paths.eventsFile, lab.paths.autoStateFile, lab.paths.autoConfigFile];
    const everything = [
      ...(await Promise.all(files.map((file) => readFile(file, "utf8")))),
      ...run.out,
      ...run.err,
      ...commands.messages,
      JSON.stringify(commands.calls.map((call) => call.args)),
    ].join("\n");
    for (const id of ["a", "b", "c"]) {
      for (const secret of lab.accounts[id]?.secrets(1) ?? []) expect(everything).not.toContain(secret);
    }
    expect(everything).not.toMatch(/FICT-|example\.invalid/);
  });
});

describe("launchd schedule (all with fakes)", () => {
  it("given install-schedule, when it runs, then it writes the plist with node, main.js, interval, log and PATH, and loads it with bootstrap", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const plistFile = join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist");
    const where: Record<string, string> = { wa: "/opt/wa/bin/wa", claude: "/opt/claude/bin/claude" };
    const deps: Partial<AutoCliDeps> = {
      launchAgentFile: plistFile,
      mainScript: "/repo/dist/cli/main.js",
      nodePath: "/opt/node/bin/node",
      uid: 501,
      resolveExecutable: async (name) => where[name] ?? null,
      fileExists: async () => true,
    };
    // When
    const run = await runCca(lab, commands, ["install-schedule", "--every", "300"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    const plist = await readFile(plistFile, "utf8");
    expect(plist).toContain("<string>/opt/node/bin/node</string>");
    expect(plist).toContain("<string>/repo/dist/cli/main.js</string>");
    expect(plist).toContain("<string>--unattended</string>");
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>300</integer>");
    expect(plist).toContain(`<string>${lab.paths.autoLogFile}</string>`);
    const pathLine = plist.split("\n").find((line) => line.includes("/opt/wa/bin")) ?? "";
    expect(pathLine).toContain("/opt/claude/bin");
    expect(pathLine).toContain("/opt/node/bin");
    const launchctl = commands.calls.filter((call) => call.command === "launchctl");
    expect(launchctl.at(-1)?.args).toEqual(["bootstrap", "gui/501", plistFile]);
  });

  it("given automatic notification and wa not installed, when it schedules, then it warns about nothing and the PATH has no wa folder", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const plistFile = join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist");
    const where: Record<string, string> = { claude: "/opt/claude/bin/claude" };
    const deps: Partial<AutoCliDeps> = {
      launchAgentFile: plistFile,
      mainScript: "/repo/dist/cli/main.js",
      nodePath: "/opt/node/bin/node",
      uid: 501,
      resolveExecutable: async (name) => where[name] ?? null,
      fileExists: async () => true,
    };
    // When
    const run = await runCca(lab, commands, ["install-schedule"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    expect([...run.out, ...run.err].join("\n")).not.toContain("Warning");
    expect(await readFile(plistFile, "utf8")).not.toContain("/opt/wa/bin");
  });

  it("given a custom notify.command whose program is missing, when it schedules, then it warns and a found program goes into the PATH", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await writeCustomNotify(lab, ["my-notifier", "--stdin"]);
    const plistFile = join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist");
    const baseDeps: Partial<AutoCliDeps> = {
      launchAgentFile: plistFile,
      mainScript: "/repo/dist/cli/main.js",
      nodePath: "/opt/node/bin/node",
      uid: 501,
      fileExists: async () => true,
    };
    // When
    const missing = await runCca(lab, commands, ["install-schedule"], {
      ...baseDeps,
      resolveExecutable: async (name) => (name === "claude" ? "/opt/claude/bin/claude" : null),
    });
    const found = await runCca(lab, commands, ["install-schedule"], {
      ...baseDeps,
      resolveExecutable: async (name) =>
        name === "my-notifier" ? "/opt/custom/bin/my-notifier" : "/opt/claude/bin/claude",
    });
    // Then
    expect(missing.out.join("\n")).toContain('could not find "my-notifier" on the PATH');
    expect(missing.exitCode).toBe(0);
    expect(found.out.join("\n")).not.toContain("Warning");
    expect(await readFile(plistFile, "utf8")).toContain("/opt/custom/bin");
  });

  it("given uninstall-schedule, when it runs, then it unloads with bootout and removes the plist", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    const plistFile = join(lab.root, "com.claude-accounts.auto.plist");
    await writeFile(plistFile, "<plist/>");
    const deps: Partial<AutoCliDeps> = { launchAgentFile: plistFile, uid: 501 };
    // When
    await runCca(lab, commands, ["uninstall-schedule"], deps);
    // Then
    expect(commands.calls.at(-1)).toMatchObject({
      command: "launchctl",
      args: ["bootout", "gui/501/com.claude-accounts.auto"],
    });
    await expect(stat(plistFile)).rejects.toThrow();
  });

  it("given a missing dist/cli/main.js, when it schedules, then it refuses without touching launchctl", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    const deps: Partial<AutoCliDeps> = {
      launchAgentFile: join(lab.root, "x.plist"),
      uid: 501,
      fileExists: async () => false,
    };
    // When
    const run = await runCca(lab, commands, ["install-schedule"], deps);
    // Then
    expect(run.exitCode).toBe(1);
    expect(commands.calls.filter((call) => call.command === "launchctl")).toEqual([]);
  });
});

describe("systemd user schedule on Linux (all with fakes)", () => {
  const linuxDeps = (): Partial<AutoCliDeps> => ({
    platform: "linux",
    mainScript: "/repo/dist/cli/main.js",
    nodePath: "/opt/node/bin/node",
    resolveExecutable: async (name) => (name === "claude" ? "/opt/claude/bin/claude" : null),
    fileExists: async () => true,
  });

  it("given install-schedule on Linux, when it runs, then it writes the service and the timer with node, main.js, interval, log and PATH, and enables the timer", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    // When
    const run = await runCca(lab, commands, ["install-schedule", "--every", "300"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(0);
    const service = await readFile(join(lab.paths.systemdUserDir, "cca-auto.service"), "utf8");
    expect(service).toContain(
      'ExecStart="/opt/node/bin/node" "/repo/dist/cli/main.js" "auto" "--apply" "--unattended" "--scheduled"',
    );
    expect(service).toContain(`StandardOutput=append:${lab.paths.autoLogFile}`);
    expect(service).toMatch(/Environment="PATH=[^"]*\/opt\/claude\/bin/u);
    expect(service).toContain(`Environment="CCA_HOME=${lab.paths.home}"`);
    const timer = await readFile(join(lab.paths.systemdUserDir, "cca-auto.timer"), "utf8");
    expect(timer).toContain("OnUnitActiveSec=300s");
    const verbs = commands.calls.filter((call) => call.command === "systemctl").map((c) => c.args.join(" "));
    expect(verbs).toEqual([
      "--user show-environment",
      "--user daemon-reload",
      "--user enable cca-auto.timer",
      "--user restart cca-auto.timer",
    ]);
    expect(commands.calls.filter((call) => call.command === "launchctl")).toEqual([]);
    expect(run.out.join("\n")).toContain("cca-auto.timer");
  });

  it("given lingering is off, when it schedules on Linux, then it warns how to turn it on", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    commands.linger = "no";
    await enable(lab, commands);
    // When
    const run = await runCca(lab, commands, ["install-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("loginctl enable-linger");
  });

  it("given no systemd user manager, when it schedules on Linux, then it exits 1 with the exact fix and writes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    commands.failSystemctl = true;
    // When
    const run = await runCca(lab, commands, ["install-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(1);
    const text = run.err.join("\n");
    expect(text).toContain("/etc/wsl.conf");
    expect(text).toContain("systemd=true");
    expect(text).toContain("wsl --shutdown");
    await expect(stat(lab.paths.systemdUserDir)).rejects.toThrow();
  });

  it("given systemctl refuses to enable, when it schedules on Linux, then it exits 1 and says how to enable by hand", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    commands.failSystemctlVerb = "enable";
    // When
    const run = await runCca(lab, commands, ["install-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("systemctl --user enable --now cca-auto.timer");
  });

  it("given systemd refuses to stop the timer, when uninstalling on Linux, then it says how to check", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["install-schedule"], linuxDeps());
    commands.failSystemctlVerb = "disable";
    // When
    const run = await runCca(lab, commands, ["uninstall-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("systemctl --user status cca-auto.timer");
  });

  it("given a missing dist/cli/main.js, when it schedules on Linux, then it refuses before touching systemctl", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, ["install-schedule"], {
      ...linuxDeps(),
      fileExists: async () => false,
    });
    // Then
    expect(run.exitCode).toBe(1);
    expect(commands.calls.filter((call) => call.command === "systemctl")).toEqual([]);
  });

  it("given an installed schedule, when uninstalling on Linux, then the timer and the service are disabled and removed", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["install-schedule"], linuxDeps());
    // When
    const run = await runCca(lab, commands, ["uninstall-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(0);
    await expect(stat(join(lab.paths.systemdUserDir, "cca-auto.timer"))).rejects.toThrow();
    await expect(stat(join(lab.paths.systemdUserDir, "cca-auto.service"))).rejects.toThrow();
    const verbs = commands.calls.filter((call) => call.command === "systemctl").map((c) => c.args.join(" "));
    expect(verbs).toContain("--user disable --now cca-auto.timer");
  });

  it("given no systemd, when uninstalling on Linux, then only the files go and it still succeeds", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["install-schedule"], linuxDeps());
    commands.failSystemctl = true;
    // When
    const run = await runCca(lab, commands, ["uninstall-schedule"], linuxDeps());
    // Then
    expect(run.exitCode).toBe(0);
    await expect(stat(join(lab.paths.systemdUserDir, "cca-auto.timer"))).rejects.toThrow();
    expect(run.out.join("\n")).toContain("systemd is not running");
  });
});

describe("discovery of the claude session folders", () => {
  it("given ps and lsof, when it discovers, then it returns the folders of the claude processes without duplicates", async () => {
    // Given
    const commands = new FakeCommands();
    commands.psOutput = "  10 /bin/zsh\n  20 /x/claude\n  30 /y/claude\n  40 /z/claude-helper\n";
    commands.lsofOutput = "p20\nfcwd\nn/work/a\np30\nfcwd\nn/work/a\n";
    // When
    const found = await discoverOpenFolders(commands);
    // Then
    expect(found).toEqual({ folders: ["/work/a"], unknown: false });
    expect(commands.calls[1]?.args).toEqual(["-a", "-d", "cwd", "-p", "20,30", "-Fn"]);
  });
});

async function rmCache(lab: Lab): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(join(lab.paths.home, "usage-cache.json"), { force: true });
}

describe("unattended auto-swap: guard", () => {
  async function pauseGuard(lab: Lab): Promise<void> {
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
  }

  it("given swapping paused by the guard, when it runs --apply --unattended with the threshold exceeded, then it does not swap, records 'paused by the guard' and the authorization stays intact", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 0);
    await seedUsage(lab, "c", 0);
    const authBefore = await readFile(lab.paths.autoConfigFile, "utf8");
    await pauseGuard(lab);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(run.out.join("\n")).toContain("paused by the guard");
    const paused = (await readEvents(lab)).find((event) => event.action === "paused");
    expect(paused).toMatchObject({ type: "auto.decision", reason: "guard-paused", applied: false });
    expect(commands.messages).toEqual([]);
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(authBefore);
    // When: the guard turns it back on (guard.json without a pause)
    const { GuardStateStore, emptyGuardState } = await import("../src/guard/guard-state.js");
    await new GuardStateStore(lab.paths.guardStateFile).save(emptyGuardState());
    await runCca(lab, commands, UNATTENDED);
    // Then: swapping resumes
    expect(await activeId(lab)).toBe("b");
  });

  it("given the slot with an identity but no credential, when the auto-swap is refused, then the guard pauses for incoherence and notifies only once", async () => {
    // Given: Claude Code left the slot incoherent (identity present, credential item vanished from the Keychain)
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);
    // When
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    const { GuardStateStore } = await import("../src/guard/guard-state.js");
    const state = await new GuardStateStore(lab.paths.guardStateFile).load();
    expect(state.paused).toMatchObject({ reason: "incoherent-slot" });
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("I paused auto-swap");
    expect(await activeId(lab)).toBe("a");
  });
});
