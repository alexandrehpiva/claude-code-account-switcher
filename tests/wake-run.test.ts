import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoConfigStore, autoConfigSchema, defaultAutoConfig } from "../src/auto/auto-config.js";
import { RunLock } from "../src/auto/run-lock.js";
import { StalledSessionStore } from "../src/wake/stalled-sessions.js";
import { enable, FakeCommands, runCca, setup } from "./auto-unattended-support.js";
import { readWakeEvents, runWakeCli, setWake, stall, wakeLab } from "./wake-support.js";

describe("wake config (auto.json)", () => {
  it("given no wake block, when the config is read, then the defaults are notify, continue and 5", () => {
    // Given
    const config = defaultAutoConfig();
    // When / Then
    expect(config.wake).toEqual({ mode: "notify", prompt: "continue", maxSessions: 5 });
  });

  it("given an auto.json written before the wake block existed, when it is loaded, then it loads with the defaults", async () => {
    // Given
    const lab = await wakeLab();
    const { wake: _wake, ...old } = defaultAutoConfig();
    await writeFile(lab.paths.autoConfigFile, JSON.stringify(old));
    // When
    const loaded = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    // Then
    expect(loaded?.wake).toEqual({ mode: "notify", prompt: "continue", maxSessions: 5 });
  });

  it.each([
    ["an unknown mode", { mode: "always" }],
    ["an empty prompt", { prompt: "" }],
    ["zero sessions", { maxSessions: 0 }],
    ["a fractional count", { maxSessions: 2.5 }],
    ["an unknown field", { loud: true }],
  ])("given %s, when the config is validated, then it is refused", (_name, wake) => {
    // Given / When
    const parsed = autoConfigSchema.safeParse({ ...defaultAutoConfig(), wake });
    // Then
    expect(parsed.success).toBe(false);
  });
});

describe("cca wake run: which sessions are woken", () => {
  it("given a session stopped on another account, when wake run is used in notify mode, then one message names its folder and age, asks for continue, and the session is marked", async () => {
    // Given
    const lab = await wakeLab("maitha-b");
    await stall(lab, "app", { accountId: "pessoal" }, 135);
    await stall(lab, "site", { accountId: "pessoal" }, 20);
    // When
    const run = await runWakeCli(lab, ["run"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(lab.notifier.messages).toHaveLength(1);
    const message = lab.notifier.messages[0] ?? "";
    expect(message).toContain("app (stopped 2 h 15 min ago)");
    expect(message).toContain("site (stopped 20 min ago)");
    expect(message).toContain('Send "continue"');
    expect(lab.launcher.requests).toEqual([]);
    expect((await lab.store.list()).every((session) => session.wokenAt !== null)).toBe(true);
  });

  it("given a notification already sent, when wake run is used again, then nothing is sent a second time", async () => {
    // Given
    const lab = await wakeLab();
    await stall(lab, "app");
    await runWakeCli(lab, ["run"]);
    // When
    const second = await runWakeCli(lab, ["run"]);
    // Then
    expect(lab.notifier.messages).toHaveLength(1);
    expect(second.out.join("\n")).toContain("no stopped session");
  });

  it("given a session stopped on the account that is active now, when wake run is used, then it is left alone, and --force wakes it", async () => {
    // Given
    const lab = await wakeLab("maitha-b");
    await stall(lab, "app", { accountId: "maitha-b" });
    // When
    await runWakeCli(lab, ["run"]);
    const sent = lab.notifier.messages.length;
    await runWakeCli(lab, ["run", "--force"]);
    // Then
    expect(sent).toBe(0);
    expect(lab.notifier.messages).toHaveLength(1);
  });

  it("given a session whose account was never known, when wake run is used without --force, then it is left alone", async () => {
    // Given
    const lab = await wakeLab("maitha-b");
    await stall(lab, "app", { accountId: null });
    // When
    await runWakeCli(lab, ["run"]);
    // Then
    expect(lab.notifier.messages).toEqual([]);
  });

  it("given --dry-run, when wake run is used, then nothing is sent, started, marked or recorded as an event", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "resume" });
    await stall(lab, "app");
    // When
    const run = await runWakeCli(lab, ["run", "--dry-run", "--json"]);
    // Then
    const result = JSON.parse(run.out.at(-1) ?? "{}");
    expect(result).toMatchObject({ dryRun: true, resumed: 1, eligible: 1 });
    expect(lab.notifier.messages).toEqual([]);
    expect(lab.launcher.requests).toEqual([]);
    expect((await lab.store.list())[0]?.wokenAt).toBeNull();
    expect(await readWakeEvents(lab.paths)).toEqual([]);
  });

  it("given mode off, when wake run is used, then nothing happens and the event says off", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "off" });
    await stall(lab, "app");
    // When
    await runWakeCli(lab, ["run", "--force"]);
    // Then
    expect(lab.notifier.messages).toEqual([]);
    expect(await readWakeEvents(lab.paths)).toMatchObject([
      { action: "off", mode: "off", trigger: "manual" },
    ]);
    expect((await lab.store.list())[0]?.wokenAt).toBeNull();
  });

  it("given seven eligible sessions and a maximum of five, when wake run is used, then five are handled and two wait for the next run", async () => {
    // Given
    const lab = await wakeLab();
    for (let index = 0; index < 7; index += 1) await stall(lab, `s${index}`, {}, index + 1);
    // When
    await runWakeCli(lab, ["run"]);
    // Then
    const sessions = await lab.store.list();
    expect(sessions.filter((session) => session.wokenAt !== null)).toHaveLength(5);
    expect(await readWakeEvents(lab.paths)).toMatchObject([{ notified: 5, deferred: 2, eligible: 7 }]);
    // And the next run takes the rest
    await runWakeCli(lab, ["run"]);
    expect((await lab.store.list()).every((session) => session.wokenAt !== null)).toBe(true);
  });

  it("given a notification that fails, when wake run is used, then it does not throw, nothing is marked woken and the event says failed", async () => {
    // Given
    const lab = await wakeLab();
    lab.notifier.fails = true;
    await stall(lab, "app");
    // When
    const run = await runWakeCli(lab, ["run"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect((await lab.store.list())[0]?.wokenAt).toBeNull();
    expect(await readWakeEvents(lab.paths)).toMatchObject([{ action: "failed", failed: 1, notified: 0 }]);
  });
});

describe("cca wake run: resume mode", () => {
  it("given a closed session, when wake run is used in resume mode, then claude --resume is launched in its folder with the prompt and the owner is told", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "resume", prompt: "keep going" });
    await stall(lab, "closed", { pid: 4001, cwd: "/work/closed" });
    // When
    await runWakeCli(lab, ["run"], { alive: () => false });
    // Then
    expect(lab.launcher.requests).toEqual([
      { sessionId: "closed", cwd: "/work/closed", prompt: "keep going" },
    ]);
    expect(lab.notifier.messages[0]).toContain("Resumed on their own");
    expect((await lab.store.list())[0]?.wokenAt).not.toBeNull();
  });

  it("given a session whose process is still open, when wake run is used in resume mode, then it is only notified and never resumed", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "resume" });
    await stall(lab, "open", { pid: 4002 });
    // When
    await runWakeCli(lab, ["run"], { alive: (pid) => pid === 4002 });
    // Then
    expect(lab.launcher.requests).toEqual([]);
    expect(lab.notifier.messages[0]).toContain("open (stopped");
    expect(await readWakeEvents(lab.paths)).toMatchObject([{ resumed: 0, notified: 1, stillOpen: 1 }]);
  });

  it("given a session with no known pid or folder, when wake run is used in resume mode, then it is only notified", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "resume" });
    await stall(lab, "nopid", { pid: null });
    await stall(lab, "nocwd", { cwd: null, pid: 4003 });
    // When
    await runWakeCli(lab, ["run"], { alive: () => false });
    // Then
    expect(lab.launcher.requests).toEqual([]);
    expect(lab.notifier.messages[0]).toContain("2 Claude Code sessions");
  });

  it("given a launch that fails, when wake run is used in resume mode, then the session is notified instead and counted as failed", async () => {
    // Given
    const lab = await wakeLab();
    await setWake(lab, { mode: "resume" });
    await stall(lab, "broken", { pid: 4004 });
    lab.launcher.failFor.add("broken");
    // When
    const run = await runWakeCli(lab, ["run"], { alive: () => false });
    // Then
    expect(run.exitCode).toBe(0);
    expect(lab.notifier.messages[0]).toContain("broken (stopped");
    expect(await readWakeEvents(lab.paths)).toMatchObject([{ resumed: 0, notified: 1, failed: 1 }]);
  });

  it("given the notify mode, when sessions with closed processes are woken, then none is resumed", async () => {
    // Given
    const lab = await wakeLab();
    await stall(lab, "closed", { pid: 4005 });
    // When
    await runWakeCli(lab, ["run"], { alive: () => false });
    // Then
    expect(lab.launcher.requests).toEqual([]);
  });
});

describe("cca wake run: what is recorded", () => {
  it("given a wake run, when the event is read, then it has counts and the trigger but no session id, folder or message text", async () => {
    // Given
    const lab = await wakeLab();
    await stall(lab, "very-secret-folder-name");
    // When
    await runWakeCli(lab, ["run"]);
    // Then
    const text = await readFile(lab.paths.eventsFile, "utf8");
    expect(text).not.toContain("very-secret-folder-name");
    expect(JSON.parse(text.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
      type: "wake.run",
      action: "done",
      trigger: "manual",
      considered: 1,
      eligible: 1,
      notified: 1,
      resumed: 0,
    });
  });
});

describe("cca wake list and clear", () => {
  it("given sessions on two accounts, when wake list is used, then each row says whether a wake would pick it", async () => {
    // Given
    const lab = await wakeLab("maitha-b");
    await stall(lab, "old-account", { accountId: "pessoal" });
    await stall(lab, "same-account", { accountId: "maitha-b" });
    // When
    const run = await runWakeCli(lab, ["list", "--json"]);
    // Then
    const parsed = JSON.parse(run.out.join("\n"));
    expect(parsed.activeAccountId).toBe("maitha-b");
    const byId = Object.fromEntries(
      parsed.sessions.map((row: { sessionId: string }) => [row.sessionId, row]),
    );
    expect(byId["old-account"]).toMatchObject({ wouldWake: true, woken: false });
    expect(byId["same-account"]).toMatchObject({ wouldWake: false });
  });

  it("given no sessions, when wake list is used, then it says so", async () => {
    // Given
    const lab = await wakeLab();
    // When
    const run = await runWakeCli(lab, ["list"]);
    // Then
    expect(run.out).toEqual(["No stopped session on record."]);
  });

  it("given sessions on record, when wake clear is used, then they are forgotten and nothing is woken", async () => {
    // Given
    const lab = await wakeLab();
    await stall(lab, "a");
    await stall(lab, "b");
    // When
    const run = await runWakeCli(lab, ["clear"]);
    // Then
    expect(run.out).toEqual(["Forgot 2 stopped sessions."]);
    expect(await new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock).list()).toEqual([]);
    expect(lab.notifier.messages).toEqual([]);
    expect((await stat(lab.paths.stalledSessionsFile)).mode & 0o777).toBe(0o600);
  });
});

describe("cca wake run: single flight", () => {
  it("given another wake run holding the lock, when wake run is used, then nothing is sent and the event says busy", async () => {
    // Given
    const lab = await wakeLab();
    await stall(lab, "app");
    const held = await new RunLock({
      file: join(lab.paths.home, "wake-run.lock"),
      clock: lab.clock,
      staleMs: 600_000,
    }).tryAcquire("other");
    // When
    await runWakeCli(lab, ["run"], { alive: () => true });
    await held?.release();
    // Then
    expect(lab.notifier.messages).toEqual([]);
    expect(await readWakeEvents(lab.paths)).toMatchObject([{ action: "busy" }]);
    expect((await lab.store.list())[0]?.wokenAt).toBeNull();
  });
});

describe("cca auto config and enable: the wake settings", () => {
  it("given the defaults, when cca auto config is shown, then the wake mode, prompt and limit are listed", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    // When
    const run = await runCca(lab, commands, ["config"]);
    const json = await runCca(lab, commands, ["config", "--json"]);
    // Then
    expect(run.out.join("\n")).toContain(
      'Waking stopped sessions: mode notify (default notify; off, notify or resume), prompt "continue"',
    );
    expect(JSON.parse(json.out.join("\n")).wake).toEqual({
      mode: "notify",
      prompt: "continue",
      maxSessions: 5,
    });
  });

  it("given enable with the wake options, when they are valid, then they are saved and the rest of the config is kept", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, [
      "enable",
      "--wake-mode",
      "resume",
      "--wake-prompt",
      "carry on",
      "--wake-max-sessions",
      "3",
    ]);
    // Then
    expect(run.exitCode).toBe(0);
    const saved = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    expect(saved?.wake).toEqual({ mode: "resume", prompt: "carry on", maxSessions: 3 });
    expect(saved?.thresholdPercent).toBe(90);
  });

  it.each([
    ["--wake-max-sessions", "0"],
    ["--wake-max-sessions", "many"],
    ["--wake-prompt", ""],
  ])(
    "given enable with %s %s, when it runs, then it is refused and nothing is saved",
    async (flag, value) => {
      // Given
      const lab = await setup([{ id: "a", cls: "work" }]);
      // When
      const run = await runCca(lab, new FakeCommands(), ["enable", flag, value]);
      // Then
      expect(run.exitCode).toBe(2);
      expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toBeNull();
    },
  );

  it("given an unknown wake mode, when enable runs, then commander refuses it", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When / Then
    await expect(runCca(lab, new FakeCommands(), ["enable", "--wake-mode", "always"])).rejects.toThrow();
  });
});
