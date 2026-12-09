// End-to-end timelines of a real incident, driving the real unattended run (CLI entry and `runUnattendedCycle`)
// with an injected clock and sleep, the file keychain backend and temp dirs. Nothing really waits and nothing
// outside the temp dirs is touched.
//
// The incident: many Claude Code processes rewrite the default login every few seconds, so every swap attempt
// that refused a login written in the last 10 s was refused again while the active account filled up to 100%,
// and every process that noticed the problem fired its own swap attempt.
import { describe, expect, it } from "vitest";
import { type AutoConfig, AutoConfigStore } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { DeliveryCode } from "../src/auto/swap-delivery.js";
import { runUnattendedCycle } from "../src/auto/unattended-run.js";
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
import {
  clockSleep,
  MINUTE,
  patchConfig,
  reasonsOf,
  recordRise,
  SECOND,
  SlotWriter,
  setLastSwap,
  setPlans,
  swapEvents,
  touchSlot,
} from "./incident-support.js";
import { ForbiddenRunner } from "./integration-support.js";
import type { Lab } from "./swap-helpers.js";

/** Account `a` fills at 2 points per minute from 90% at t0: it hits 100% five minutes in. */
/** The default recent-write window stays on (the helper `UNATTENDED` turns it off). */
const RUN = ["--apply", "--unattended"];
const START_PERCENT = 90;
const RISE_PER_MINUTE = 2;
const WRITER_PERIOD_MS = 8 * SECOND;
const OLD_STYLE: Partial<AutoConfig> = { swapPersistMinutes: 0, urgentRecentWriteMs: 10 * SECOND };

function percentAt(elapsedMs: number): number {
  return Math.min(100, START_PERCENT + (RISE_PER_MINUTE * elapsedMs) / MINUTE);
}

async function incidentSetup(config: Partial<AutoConfig> = {}) {
  const lab = await setup([
    { id: "a", cls: "work", label: "Work A" },
    { id: "b", cls: "work", label: "Work B" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await patchConfig(lab, config);
  await seedUsage(lab, "a", START_PERCENT);
  await seedUsage(lab, "b", 10);
  const t0 = lab.clock.now();
  await touchSlot(lab, new Date(t0.getTime() - MINUTE));
  return { lab, commands, t0 };
}

describe("(A) the slot is rewritten every few seconds while the account fills up", () => {
  it("given a writer that keeps the login 'recently written', when the account is at 90% rising, then the swap retries with backoff and commits seconds in, before 100%", async () => {
    // Given: other processes rewrite the login every 8 s, the last write 1 s before the first attempt
    const { lab, commands, t0 } = await incidentSetup();
    const writer = new SlotWriter(lab, new Date(t0.getTime() - SECOND), WRITER_PERIOD_MS);
    await writer.sync();
    const waits: number[] = [];
    // When
    const run = await runCca(lab, commands, RUN, { sleep: clockSleep(lab, writer, waits) });
    // Then: the first attempt is refused for the recent write, the retry commits
    const elapsed = lab.clock.now().getTime() - t0.getTime();
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
    expect(reasonsOf(await swapEvents(lab))).toEqual([
      DeliveryCode.RefusedRecentWrite,
      DeliveryCode.Committed,
    ]);
    expect(waits).toEqual([2000]);
    expect(elapsed).toBeLessThanOrEqual(10 * SECOND);
    expect(percentAt(elapsed)).toBeLessThan(100);
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).not.toBeNull();
    expect(state.refusal).toBeNull();
  });

  it("given a writer that overlaps several retries, when the account is at 90% rising, then the backoff grows 2, 3, 4.5, 5 s and it still commits well before 100%", async () => {
    // Given: a burst of writes every 1.5 s for the first 12 s, then the writers go quiet
    const { lab, commands, t0 } = await incidentSetup();
    const burstEnd = t0.getTime() + 12 * SECOND;
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
      if (lab.clock.now().getTime() < burstEnd)
        await touchSlot(lab, new Date(lab.clock.now().getTime() - 500));
    };
    await touchSlot(lab, new Date(t0.getTime() - 500));
    // When
    await runCca(lab, commands, RUN, { sleep });
    // Then
    const elapsed = lab.clock.now().getTime() - t0.getTime();
    expect(await activeId(lab)).toBe("b");
    expect(waits.slice(0, 4)).toEqual([2000, 3000, 4500, 5000]);
    expect(elapsed).toBeLessThan(30 * SECOND);
    expect(percentAt(elapsed)).toBeLessThan(100);
    expect(reasonsOf(await swapEvents(lab)).at(-1)).toBe(DeliveryCode.Committed);
  });
});

describe("(E) control: the same timeline with the old configuration fails", () => {
  it("given a strict 10 s window and no persistence, when the same writer runs until the account reaches 100%, then every run gives up and the slot stays on the full account", async () => {
    // Given the old behaviour as configuration: no persistence, the strict window for every swap
    const { lab, commands, t0 } = await incidentSetup(OLD_STYLE);
    const writer = new SlotWriter(lab, new Date(t0.getTime() - SECOND), WRITER_PERIOD_MS);
    await writer.sync();
    const sleep = clockSleep(lab, writer);
    // When: a run every minute while the account fills up (90% to 100% in 5 minutes)
    let reachedFull = false;
    for (let minute = 0; minute <= 6; minute += 1) {
      lab.clock.set(new Date(t0.getTime() + minute * MINUTE));
      await writer.sync();
      const percent = percentAt(minute * MINUTE);
      await seedUsage(lab, "a", percent);
      await runCca(lab, commands, RUN, { sleep });
      reachedFull = reachedFull || percent >= 100;
      // Then: still on `a` after every run, even once it is full
      expect(await activeId(lab)).toBe("a");
    }
    expect(reachedFull).toBe(true);
    const attempts = await swapEvents(lab);
    expect(attempts.some((event) => event.reason === DeliveryCode.Committed)).toBe(false);
    expect(
      attempts.filter((event) => event.reason === DeliveryCode.RefusedRecentWrite).length,
    ).toBeGreaterThan(6);
    expect((await new AutoStateStore(lab.paths.autoStateFile).load()).lastSwapAt).toBeNull();
  });

  it("given the old configuration and no other process writing, when the same account is at 90%, then it commits at once: the writer is what the old behaviour could not handle", async () => {
    // Given
    const { lab, commands } = await incidentSetup(OLD_STYLE);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(reasonsOf(await swapEvents(lab))).toEqual([DeliveryCode.Committed]);
  });
});

describe("(B) thirty processes notice the problem at once", () => {
  it("given 30 concurrent scheduled runs and limit hooks and a writer on the slot, when they all fire, then exactly one swap is delivered and the rest wait or are superseded", async () => {
    // Given: 30 runs sharing the home and the injected clock; ten of them are limit hooks
    const { lab, commands, t0 } = await incidentSetup();
    const writer = new SlotWriter(lab, new Date(t0.getTime() - SECOND), WRITER_PERIOD_MS);
    await writer.sync();
    const config = (await new AutoConfigStore(lab.paths.autoConfigFile).load()) as AutoConfig;
    // Delivery backoffs (2 s and up) move the clock; run lock polls (milliseconds) only yield.
    const sleep = async (ms: number): Promise<void> => {
      if (ms >= SECOND) {
        lab.clock.advance(ms);
        await writer.sync();
      } else {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    };
    const run = (index: number) =>
      runUnattendedCycle({
        paths: lab.paths,
        config,
        swapper: lab.swapper(),
        clock: lab.clock,
        meterRunner: new ForbiddenRunner(),
        claudeCommand: "claude",
        timeZone: "UTC",
        commands,
        resolveExecutable: async (name) => (name === "wa" ? WA_PATH : null),
        writeTerminal: null,
        sleep,
        runLockPollMs: 5,
        scheduled: index % 3 !== 0,
        limitHit: index % 3 === 0,
        apply: true,
        log: () => undefined,
      });
    // When
    const results = await Promise.all(Array.from({ length: 30 }, (_, index) => run(index)));
    // Then
    expect(results.filter((result) => result.outcome === SwapOutcome.Committed)).toHaveLength(1);
    for (const result of results.filter((entry) => entry.outcome !== SwapOutcome.Committed)) {
      expect([null, DeliveryCode.RunLockSuperseded, DeliveryCode.RunLockBusy]).toContain(result.outcome);
    }
    expect(await activeId(lab)).toBe("b");
    expect(await lab.swapper().listJournal()).toHaveLength(1);
    const committed = (await swapEvents(lab)).filter((event) => event.reason === DeliveryCode.Committed);
    expect(committed).toHaveLength(1);
    expect(commands.messages).toHaveLength(1);
    const elapsed = lab.clock.now().getTime() - t0.getTime();
    expect(percentAt(elapsed)).toBeLessThan(100);
  });
});

describe("(C) a small account and a large account under the load of fifteen agents", () => {
  async function capacitySetup(plans: Record<string, string>, bPercent: number) {
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
      { id: "c", cls: "personal", label: "Personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await setPlans(lab, plans);
    // Fifteen agents: 6 points per minute for five minutes, ending at 91%
    await recordRise(lab, "a", 91, 6, 5);
    await seedUsage(lab, "a", 91);
    await seedUsage(lab, "b", bPercent);
    await seedUsage(lab, "c", 20);
    await setLastSwap(lab, 40);
    await touchSlot(lab, new Date(lab.clock.now().getTime() - MINUTE));
    return { lab, commands };
  }

  it("given a Pro-like emptier account and a Team-like account with a window five times larger, when the active Pro account passes the threshold, then the slot goes to the one that lasts", async () => {
    // Given
    const { lab, commands } = await capacitySetup({ a: "pro", b: "max", c: "pro" }, 40);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision?.message).toContain("Skipped for a short runway");
    expect(decision?.message).toContain("c (");
    expect(commands.messages[0]).toContain("Work B");
  });

  it("given the old order (no runway check), when the same accounts run, then the small emptier account is picked: the runway is what changes the outcome", async () => {
    // Given: a minimum runway of 0 makes every destination 'last long enough', the old behaviour
    const { lab, commands } = await capacitySetup({ a: "pro", b: "max", c: "pro" }, 40);
    await patchConfig(lab, { minRunwayMinutes: 0 });
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("c");
  });

  it("given two small accounts and no destination that lasts, when the run swaps, then it warns with the runway and checks again at the short interval", async () => {
    // Given: both destinations are Pro-like and none lasts 15 minutes under the load
    const { lab, commands } = await capacitySetup({ a: "pro", b: "pro", c: "pro" }, 40);
    await patchConfig(lab, { checkMinSeconds: 40, checkMaxSeconds: 600 });
    // When
    const run = await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(["b", "c"]).toContain(await activeId(lab));
    expect(run.out.join("\n")).toContain("will last about");
    expect(commands.messages[0]).toContain("will last about");
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(Date.parse(state.nextCheckAt ?? "") - lab.clock.now().getTime()).toBe(40 * SECOND);
  });
});

describe("(D) an account at 43% rising fast, 12 minutes after the previous swap", () => {
  async function returnSetup(rising: boolean): Promise<{ lab: Lab; commands: FakeCommands }> {
    const lab = await setup([
      { id: "a", cls: "personal", label: "Personal" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    if (rising) await recordRise(lab, "a", 43, 4, 4);
    await seedUsage(lab, "a", 43);
    await seedUsage(lab, "b", 15);
    await setLastSwap(lab, 12);
    await touchSlot(lab, new Date(lab.clock.now().getTime() - MINUTE));
    return { lab, commands };
  }

  it("given the pace would fill the account in about 11 minutes, when the run decides, then it returns to the preferred class despite the 30 min minimum interval", async () => {
    // Given
    const { lab, commands } = await returnSetup(true);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("b");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision?.reason).toBe("return-preferred");
  });

  it("given the same account at the same percentage but not rising, when the run decides, then the minimum interval still holds it (the pace is what changes the outcome)", async () => {
    // Given
    const { lab, commands } = await returnSetup(false);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("a");
    expect(await swapEvents(lab)).toEqual([]);
  });
});
