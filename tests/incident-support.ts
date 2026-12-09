// Shared support for the end-to-end incident tests: a fake clock, a process that keeps rewriting the slot,
// history and registry seeding. Everything lives in temp dirs with the file keychain backend.
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { type AutoConfig, AutoConfigStore } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import type { UsageSample } from "../src/core/types.js";
import { RegistryStore } from "../src/registry/store.js";
import { readEvents } from "./auto-unattended-support.js";
import { type Lab, listFiles } from "./swap-helpers.js";

export const SECOND = 1000;
export const MINUTE = 60_000;
/** The reset time that `seedUsage` writes in the header files (weeks away: the reset is always "far"). */
export const RESET_ISO = new Date(1_798_588_800 * SECOND).toISOString();

export async function patchConfig(lab: Lab, patch: Partial<AutoConfig>): Promise<void> {
  const store = new AutoConfigStore(lab.paths.autoConfigFile);
  const current = await store.load();
  if (current !== null) await store.save({ ...current, ...patch });
}

/** Plan labels in the registry (the setup helper does not set them). */
export async function setPlans(lab: Lab, plans: Readonly<Record<string, string>>): Promise<void> {
  const store = new RegistryStore(lab.paths.registryFile);
  const { accounts: records } = await store.load();
  await store.save(records.map((record) => ({ ...record, plan: plans[record.id] ?? record.plan })));
}

export async function setLastSwap(lab: Lab, minutesAgo: number): Promise<void> {
  const store = new AutoStateStore(lab.paths.autoStateFile);
  const at = new Date(lab.clock.now().getTime() - minutesAgo * MINUTE).toISOString();
  await store.save({ ...(await store.load()), lastSwapAt: at });
}

/** A measurement `minutesAgo` before now: the 5 hour window at `five`, the weekly window at 20%. */
export function sampleAt(lab: Lab, id: string, minutesAgo: number, five: number): UsageSample {
  return {
    accountId: id,
    measuredAt: new Date(lab.clock.now().getTime() - minutesAgo * MINUTE).toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: RESET_ISO,
    weeklyPercent: 20,
    weeklyResetsAt: RESET_ISO,
    blocked: false,
  };
}

/** Stored history of `id`: its 5 hour percentage every minute, ending at `endPercent` now and rising `perMinute`. */
export async function recordRise(
  lab: Lab,
  id: string,
  endPercent: number,
  perMinute: number,
  minutes: number,
): Promise<void> {
  const samples = Array.from({ length: minutes + 1 }, (_, index) => {
    const back = minutes - index;
    return sampleAt(lab, id, back, endPercent - perMinute * back);
  });
  await new UsageHistoryStore(lab.paths.usageHistoryFile).record(samples, lab.clock.now());
}

/** Makes everything in the slot look written at `at`, as seen by the injected clock. */
export async function touchSlot(lab: Lab, at: Date): Promise<void> {
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
}

/**
 * Other Claude Code processes that keep refreshing the login: the slot is rewritten at `firstWriteAt` and every
 * `periodMs` after it. `sync` makes the slot look written at the latest write that is not in the future; the
 * test sleep calls it after moving the clock.
 */
export class SlotWriter {
  constructor(
    private readonly lab: Lab,
    private readonly firstWriteAt: Date,
    private readonly periodMs: number,
  ) {}

  async sync(): Promise<void> {
    const now = this.lab.clock.now().getTime();
    const first = this.firstWriteAt.getTime();
    if (now < first) return;
    const writes = Math.floor((now - first) / this.periodMs);
    await touchSlot(this.lab, new Date(first + writes * this.periodMs));
  }
}

/** A sleep that moves the injected clock (nothing really waits) and lets the slot writer run. */
export function clockSleep(lab: Lab, writer: SlotWriter | null, waits: number[] = []) {
  return async (ms: number): Promise<void> => {
    waits.push(ms);
    lab.clock.advance(ms);
    await writer?.sync();
  };
}

export async function swapEvents(lab: Lab) {
  return (await readEvents(lab)).filter((event) => event.type === "auto.swap");
}

export function reasonsOf(events: readonly Record<string, unknown>[]): unknown[] {
  return events.map((event) => event.reason);
}
