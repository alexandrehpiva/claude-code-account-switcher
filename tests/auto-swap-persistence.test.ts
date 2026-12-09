import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type AutoConfig, AutoConfigStore } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { DeliveryCode } from "../src/auto/swap-delivery.js";
import { runUnattendedCycle } from "../src/auto/unattended-run.js";
import { systemClock } from "../src/core/types.js";
import { SwapOutcome } from "../src/swap/constants.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  WA_PATH,
} from "./auto-unattended-support.js";
import { ForbiddenRunner } from "./integration-support.js";
import { type Lab, listFiles } from "./swap-helpers.js";

const SECOND = 1000;
const OLD_WRITE_AGE_MS = 60_000;
const RUN = ["--apply", "--unattended"];

async function patchConfig(lab: Lab, patch: Partial<AutoConfig>): Promise<void> {
  const store = new AutoConfigStore(lab.paths.autoConfigFile);
  const current = await store.load();
  if (current !== null) await store.save({ ...current, ...patch });
}

/** `a` active at 95% (an urgent exit by threshold), `b` at 10%, the strict 10 s window left on, config defaults. */
async function urgentSetup(config: Partial<AutoConfig> = {}): Promise<{ lab: Lab; commands: FakeCommands }> {
  const lab = await setup([
    { id: "a", cls: "work", label: "Work A" },
    { id: "b", cls: "work", label: "Work B" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await patchConfig(lab, config);
  await seedUsage(lab, "a", 95);
  await seedUsage(lab, "b", 10);
  return { lab, commands };
}

/** Everything in the slot looks written `ageMs` ago, as seen by the injected clock. */
async function slotWrittenAgo(lab: Lab, ageMs: number): Promise<void> {
  const at = new Date(lab.clock.now().getTime() - ageMs);
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
}

async function swapEvents(lab: Lab) {
  return (await readEvents(lab)).filter((event) => event.type === "auto.swap");
}

describe("persistent delivery of an urgent exit (end to end)", () => {
  it("given the slot written 5 s ago, when an urgent exit runs, then the short window lets the first attempt commit without waiting", async () => {
    // Given
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, 5000);
    const waits: number[] = [];
    // When
    const run = await runCca(lab, commands, RUN, { sleep: async (ms) => void waits.push(ms) });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(waits).toEqual([]);
    const events = await swapEvents(lab);
    expect(events.map((event) => [event.action, event.reason])).toEqual([
      ["committed", DeliveryCode.Committed],
    ]);
  });

  it("given the slot written 1 s ago, when an urgent exit runs, then it retries after 2 s inside the same run and commits", async () => {
    // Given
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, 1000);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(waits).toEqual([2000]);
    const events = await swapEvents(lab);
    expect(events.map((event) => [event.action, event.reason])).toEqual([
      ["refused", DeliveryCode.RefusedRecentWrite],
      ["committed", DeliveryCode.Committed],
    ]);
    expect(run.out.join("\n")).toContain("[swap-refused-recent-write]");
    expect(run.out.join("\n")).toContain("Trying again in 2 s.");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).not.toContain("It took");
  });

  it("given the incident (slot written nonstop for 40 s), when an urgent exit runs, then it commits as soon as the writes stop and the notification says it took long", async () => {
    // Given
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, 500);
    let slept = 0;
    const sleep = async (ms: number): Promise<void> => {
      slept += ms;
      lab.clock.advance(ms);
      if (slept < 40 * SECOND) await slotWrittenAgo(lab, 500);
    };
    // When
    await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(slept).toBeGreaterThanOrEqual(40 * SECOND);
    expect(slept).toBeLessThan(60 * SECOND);
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("Swapped the Claude Code account");
    expect(commands.messages[0]).toMatch(/It took \d+ s and \d+ attempts/);
    const events = await swapEvents(lab);
    expect(events.length).toBeLessThanOrEqual(8);
    expect(events.at(-1)?.reason).toBe(DeliveryCode.Committed);
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).not.toBeNull();
    expect(state.refusal).toBeNull();
  });

  it("given the slot written nonstop for good, when an urgent exit runs, then it stops at the deadline, notifies once, and a second run does not notify again", async () => {
    // Given
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, 500);
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await slotWrittenAgo(lab, 500);
    };
    // When
    const first = await runCca(lab, commands, RUN, { sleep });
    const afterFirst = [...commands.messages];
    lab.clock.advance(60 * SECOND);
    await slotWrittenAgo(lab, 500);
    await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(first.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toContain(
      "ATTENTION: could not swap the Claude Code account from Work A to Work B in 5 min",
    );
    expect(afterFirst[0]).toContain("cca swap b --live");
    expect(commands.messages).toHaveLength(1);
    const events = await swapEvents(lab);
    expect(events.filter((event) => event.reason === DeliveryCode.Deadline)).toHaveLength(2);
    expect(
      events.filter((event) => event.reason === DeliveryCode.RefusedRecentWrite).length,
    ).toBeLessThanOrEqual(24);
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).toBeNull();
    expect(state.refusal).toMatchObject({ key: "a->b", rounds: 2, notified: true });
  });

  it("given the notification failing at the deadline, when the run ends, then the failure is an event and nothing throws", async () => {
    // Given
    const { lab, commands } = await urgentSetup({ swapPersistMinutes: 1 });
    commands.failWa = true;
    await slotWrittenAgo(lab, 500);
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await slotWrittenAgo(lab, 500);
    };
    // When
    const run = await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    const notifications = (await readEvents(lab)).filter((event) => event.type === "auto.notify");
    expect(notifications.length).toBeGreaterThan(0);
    expect(await activeId(lab)).toBe("a");
  });

  it("given persistence configured to 0, when an urgent exit is refused, then the classic four attempts apply", async () => {
    // Given
    const { lab, commands } = await urgentSetup({ swapPersistMinutes: 0 });
    await slotWrittenAgo(lab, 5000);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
      await slotWrittenAgo(lab, 5000);
    };
    // When
    await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(waits).toEqual([15_000, 15_000, 15_000]);
    expect(await activeId(lab)).toBe("a");
  });

  it("given a non-urgent exit (return to the preferred class), when the slot was written 5 s ago, then the strict window still applies", async () => {
    // Given a personal account active, a work account with plenty of headroom
    const lab = await setup([
      { id: "p", cls: "personal", label: "Personal" },
      { id: "w", cls: "work", label: "Work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "p", 10);
    await seedUsage(lab, "w", 5);
    await slotWrittenAgo(lab, 5000);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    await runCca(lab, commands, RUN, { sleep });
    // Then
    const events = await swapEvents(lab);
    expect(events[0]?.action).toBe("refused");
    expect(events[0]?.reason).toBe(DeliveryCode.RefusedRecentWrite);
    expect(waits[0]).toBe(15_000);
  });
});

describe("single-flight in a scheduled run", () => {
  async function plantLock(lab: Lab, pid: number): Promise<void> {
    await mkdir(lab.paths.home, { recursive: true });
    await writeFile(
      join(lab.paths.home, "auto-run.lock"),
      JSON.stringify({ pid, token: "other", startedAt: lab.clock.now().toISOString(), holder: "limit-hit" }),
    );
  }

  it("given another run holding the lock for good, when a run decides to swap, then it waits its budget, attempts nothing and notifies nothing", async () => {
    // Given
    const { lab, commands } = await urgentSetup({ runLockWaitSeconds: 1 });
    await plantLock(lab, process.pid);
    let slept = 0;
    const sleep = async (ms: number): Promise<void> => {
      slept += ms;
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, RUN, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    expect(slept).toBe(1000);
    expect(await activeId(lab)).toBe("a");
    const events = await swapEvents(lab);
    expect(events.map((event) => event.reason)).toEqual([DeliveryCode.RunLockWait, DeliveryCode.RunLockBusy]);
    expect(events.every((event) => event.action === "deferred")).toBe(true);
    expect(commands.messages).toEqual([]);
    expect(await readFile(join(lab.paths.home, "auto-run.lock"), "utf8")).toContain('"token":"other"');
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).toBeNull();
    expect(state.refusal).toBeNull();
  });

  it("given a lock left by a dead run, when a run decides to swap, then it takes the lock over and swaps", async () => {
    // Given
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, OLD_WRITE_AGE_MS);
    await plantLock(lab, 4_000_000);
    // When
    await runCca(lab, commands, RUN);
    // Then
    expect(await activeId(lab)).toBe("b");
    await expect(readFile(join(lab.paths.home, "auto-run.lock"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("given the swap already done by the run that held the lock, when this run finishes waiting, then it reports it as superseded and does not swap again", async () => {
    // Given the holder is another process that swaps to b (here: simulated during the wait)
    const { lab, commands } = await urgentSetup();
    await plantLock(lab, process.pid);
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await lab.swapper().swap("b");
      await rm(join(lab.paths.home, "auto-run.lock"), { force: true });
    };
    // When
    const run = await runCca(lab, commands, [...RUN, "--json"], { sleep });
    // Then
    const json = run.out.find((line) => line.startsWith("{"));
    const result = JSON.parse(json ?? "{}") as { outcome: string };
    expect(result.outcome).toBe(DeliveryCode.RunLockSuperseded);
    expect(commands.messages).toEqual([]);
    const events = await swapEvents(lab);
    expect(events.map((event) => event.reason)).toEqual([
      DeliveryCode.RunLockWait,
      DeliveryCode.RunLockSuperseded,
    ]);
  });

  it("given 30 real parallel scheduled runs that all see the account over the threshold, when they run, then exactly one swap is attempted and committed", async () => {
    // Given 30 cycles with their own swapper, sharing the home, a lock poll of 5 ms and a real (short) sleep
    const { lab, commands } = await urgentSetup();
    await slotWrittenAgo(lab, OLD_WRITE_AGE_MS);
    const config = (await new AutoConfigStore(lab.paths.autoConfigFile).load()) as AutoConfig;
    const sleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)));
    const run = () =>
      runUnattendedCycle({
        paths: lab.paths,
        config,
        swapper: lab.swapper(),
        clock: systemClock,
        meterRunner: new ForbiddenRunner(),
        claudeCommand: "claude",
        timeZone: "UTC",
        commands,
        resolveExecutable: async (name) => (name === "wa" ? WA_PATH : null),
        writeTerminal: null,
        sleep,
        runLockPollMs: 5,
        scheduled: true,
        apply: true,
        log: () => undefined,
      });
    // When
    const results = await Promise.all(Array.from({ length: 30 }, run));
    // Then
    expect(results.filter((result) => result.outcome === SwapOutcome.Committed)).toHaveLength(1);
    const others = results.filter((result) => result.outcome !== SwapOutcome.Committed);
    expect(others).toHaveLength(29);
    for (const result of others) {
      expect([null, DeliveryCode.RunLockSuperseded, DeliveryCode.RunLockBusy]).toContain(result.outcome);
    }
    expect(await activeId(lab)).toBe("b");
    const attempts = (await swapEvents(lab)).filter((event) => String(event.reason).startsWith("swap-"));
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.reason).toBe(DeliveryCode.Committed);
    const journal = await lab.swapper().listJournal();
    expect(journal).toHaveLength(1);
    expect(commands.messages).toHaveLength(1);
  });
});
