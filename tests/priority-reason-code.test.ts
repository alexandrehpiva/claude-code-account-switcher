// The journal of a swap made by a priority carries the code of the decision that caused it.
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { PriorityPhase, type PriorityState, PriorityStore } from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import {
  activeId,
  enable,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";
import { FakeLauncher, FakeNotifier } from "./wake-support.js";

const HOUR_MS = 3_600_000;
const PAST = 1_796_644_800 - 60;

function priorityFor(lab: Lab, overrides: Partial<PriorityState> = {}): PriorityState {
  const now = lab.clock.now();
  return {
    accountId: "b",
    startedAt: new Date(now.getTime() - HOUR_MS).toISOString(),
    until: new Date(now.getTime() + 3 * HOUR_MS).toISOString(),
    stopAtPercent: 100,
    phase: PriorityPhase.Holding,
    phaseSince: new Date(now.getTime() - HOUR_MS).toISOString(),
    waiting: null,
    relayingTo: null,
    returnAt: null,
    origin: Origin.App,
    ...overrides,
  };
}

async function run(lab: Lab, commands: FakeCommands): Promise<void> {
  await runCca(lab, commands, UNATTENDED, {
    notifier: new FakeNotifier(),
    wakeLauncher: new FakeLauncher(),
    sleep: async (ms) => lab.clock.advance(ms),
  });
}

async function ready() {
  const lab = await setup(["a", "b", "c"].map((id) => ({ id, cls: "work" as const })));
  const commands = new FakeCommands();
  await enable(lab, commands);
  return { lab, commands };
}

const journalOf = async (lab: Lab) => (await lab.swapper().listJournal()).at(-1);

describe("reasonCode of the swaps a priority makes", () => {
  it("given a priority on an account that is not in the slot, when the run takes the slot for it, then the journal says priority-enter", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "a", 30);
    await seedUsage(lab, "b", 10);
    await seedUsage(lab, "c", 10);
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      priorityFor(lab),
      lab.clock.now(),
    );
    // When
    await run(lab, commands);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(await journalOf(lab)).toMatchObject({
      outcome: "committed",
      to: "b",
      reasonCode: "priority-enter",
    });
  });

  it("given a relaying priority whose window reopened, when the run brings the account back, then the journal says priority-return", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "a", 30);
    await seedUsage(lab, "b", 100, 40, PAST);
    await seedUsage(lab, "c", 10);
    await new AutoStateStore(lab.paths.autoStateFile).update({
      lastSwapAt: new Date(lab.clock.now().getTime() - 5 * 60_000).toISOString(),
    });
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      priorityFor(lab, {
        phase: PriorityPhase.Relaying,
        relayingTo: "a",
        returnAt: new Date(PAST * 1000).toISOString(),
      }),
      lab.clock.now(),
    );
    // When
    await run(lab, commands);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(await journalOf(lab)).toMatchObject({
      outcome: "committed",
      to: "b",
      reasonCode: "priority-return",
    });
  });
});
