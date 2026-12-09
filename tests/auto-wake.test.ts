import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { RunLock } from "../src/auto/run-lock.js";
import { StalledSessionStore } from "../src/wake/stalled-sessions.js";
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
import type { Lab } from "./swap-helpers.js";
import { FakeLauncher, FakeNotifier } from "./wake-support.js";

const TWO_ACCOUNTS = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
];

async function ready(usage: { a: number; b: number }, wake?: string[]) {
  const lab = await setup(TWO_ACCOUNTS);
  const commands = new FakeCommands();
  await enable(lab, commands, wake);
  await seedUsage(lab, "a", usage.a);
  await seedUsage(lab, "b", usage.b);
  return { lab, commands, notifier: new FakeNotifier(), launcher: new FakeLauncher() };
}

async function stallOn(lab: Lab, id: string, accountId: string | null, pid: number | null = 4000) {
  await new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock).record({
    sessionId: id,
    cwd: `/work/${id}`,
    transcriptPath: null,
    pid,
    accountId,
    at: new Date(lab.clock.now().getTime() - 5 * 60_000).toISOString(),
  });
}

async function wakeEvents(lab: Lab) {
  return (await readEvents(lab)).filter((event) => event.type === "wake.run");
}

describe("auto run: waking stopped sessions after a swap", () => {
  it("given a session stopped on the blocked account, when the auto run swaps away from it, then the owner gets the swap message and then one wake message, and a wake.run event with counts", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 100, b: 10 });
    await stallOn(lab, "app", "a");
    // When
    await runCca(lab, commands, [...UNATTENDED, "--limit-hit"], { notifier, wakeLauncher: launcher });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(notifier.messages).toHaveLength(2);
    expect(notifier.messages[0]).toMatch(/swapped|moved|switched/i);
    expect(notifier.messages[1]).toContain("app (stopped");
    expect(launcher.requests).toEqual([]);
    expect(await wakeEvents(lab)).toMatchObject([
      {
        action: "done",
        trigger: "swap",
        origin: "limit-hook",
        mode: "notify",
        eligible: 1,
        notified: 1,
        resumed: 0,
      },
    ]);
  });

  it("given the resume mode and a closed session, when the auto run swaps, then the session is resumed with the configured prompt", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 100, b: 10 }, [
      "--wake-mode",
      "resume",
      "--wake-prompt",
      "carry on",
    ]);
    await stallOn(lab, "closed", "a", 2_000_000_000); // a pid that does not exist
    // When
    await runCca(lab, commands, [...UNATTENDED, "--scheduled"], { notifier, wakeLauncher: launcher });
    // Then
    expect(launcher.requests).toEqual([{ sessionId: "closed", cwd: "/work/closed", prompt: "carry on" }]);
    expect(await wakeEvents(lab)).toMatchObject([{ trigger: "swap", origin: "scheduled", resumed: 1 }]);
  });

  it("given no stopped session, when the auto run swaps, then it still records a wake.run event with zero counts and sends only the swap message", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 100, b: 10 });
    // When
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    // Then
    expect(notifier.messages).toHaveLength(1);
    expect(await wakeEvents(lab)).toMatchObject([
      { action: "none", eligible: 0, notified: 0, trigger: "swap" },
    ]);
  });

  it("given a wake that fails (the notification of the wake throws), when the auto run swaps, then the swap stays and the exit code is 0", async () => {
    // Given
    const { lab, commands, launcher } = await ready({ a: 100, b: 10 });
    await stallOn(lab, "app", "a");
    let calls = 0;
    const notifier = {
      async send(text: string) {
        calls += 1;
        if (calls > 1) throw new Error("wake notification failed");
        void text;
        return "whatsapp" as const;
      },
    };
    // When
    const run = await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await wakeEvents(lab)).toMatchObject([{ action: "failed", failed: 1 }]);
  });

  it("given a wake lock held by another live run, when the auto run swaps, then the swap stays and the wake is skipped as busy", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 100, b: 10 });
    await stallOn(lab, "app", "a");
    const held = await new RunLock({
      file: `${lab.paths.home}/wake-run.lock`,
      clock: lab.clock,
      staleMs: 600_000,
    }).tryAcquire("other");
    // When
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    await held?.release();
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(notifier.messages).toHaveLength(1);
    expect(await wakeEvents(lab)).toMatchObject([{ action: "busy" }]);
  });

  it("given the same session already woken, when a later auto run swaps again, then it is not woken twice", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 100, b: 10 });
    await stallOn(lab, "app", "a");
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    const sent = notifier.messages.length;
    // When
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    // Then
    expect(notifier.messages).toHaveLength(sent);
  });
});

describe("auto run: the active account has headroom again", () => {
  it("given a session stopped on an earlier account and an active account within its limit, when the auto run measures, then the session is woken once", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 20, b: 10 });
    await stallOn(lab, "app", "b");
    // When
    await runCca(lab, commands, [...UNATTENDED, "--scheduled"], { notifier, wakeLauncher: launcher });
    await runCca(lab, commands, [...UNATTENDED, "--scheduled", "--fresh"], {
      notifier,
      wakeLauncher: launcher,
    });
    // Then
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain("app (stopped");
    expect(await wakeEvents(lab)).toMatchObject([{ trigger: "recovered", origin: "scheduled", notified: 1 }]);
  });

  it("given only sessions of the active account, when the auto run measures, then it does not wake and writes no wake event", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 20, b: 10 });
    await stallOn(lab, "app", "a");
    // When
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    // Then
    expect(notifier.messages).toEqual([]);
    expect(await wakeEvents(lab)).toEqual([]);
  });

  it("given wake mode off, when the auto run measures with stopped sessions waiting, then nothing is woken and no event is written on each run", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 20, b: 10 }, ["--wake-mode", "off"]);
    await stallOn(lab, "app", "b");
    // When
    await runCca(lab, commands, UNATTENDED, { notifier, wakeLauncher: launcher });
    // Then
    expect(notifier.messages).toEqual([]);
    expect(await wakeEvents(lab)).toEqual([]);
    expect((await new AutoConfigStore(lab.paths.autoConfigFile).load())?.wake.mode).toBe("off");
  });

  it("given a run without --apply, when sessions are waiting, then nothing is woken", async () => {
    // Given
    const { lab, commands, notifier, launcher } = await ready({ a: 20, b: 10 });
    await stallOn(lab, "app", "b");
    // When
    await runCca(lab, commands, ["--recent-window-ms", "0", "--unattended"], {
      notifier,
      wakeLauncher: launcher,
    });
    // Then
    expect(notifier.messages).toEqual([]);
    expect(await readFile(lab.paths.stalledSessionsFile, "utf8")).toContain('"wokenAt": null');
  });
});
