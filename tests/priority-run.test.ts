// The priority inside the unattended run (and the router): the lab accounts are fictitious, the clock is injected,
// no real swap: the swapper is the file-keychain one of the lab.
import { readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import {
  PriorityEndReason,
  PriorityPhase,
  type PriorityState,
  PriorityStore,
} from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import { PauseReason } from "../src/guard/constants.js";
import { emptyGuardState, GuardStateStore } from "../src/guard/guard-state.js";
import { ClaudeCapacityJudge } from "../src/router/claude-capacity.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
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
  WORK_FOLDER,
} from "./auto-unattended-support.js";
import { type Lab, listFiles } from "./swap-helpers.js";
import { FakeLauncher, FakeNotifier } from "./wake-support.js";

const HOUR_MS = 3_600_000;
/** The lab clock starts at 2026-12-07T12:00:00Z. */
const LAB_NOW_EPOCH = 1_796_644_800;
const IN_2H = LAB_NOW_EPOCH + 7200;
const PAST = LAB_NOW_EPOCH - 60;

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

async function store(lab: Lab, state: PriorityState | null): Promise<PriorityStore> {
  const priorityStore = new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile);
  if (state !== null) await priorityStore.start(state, lab.clock.now());
  return priorityStore;
}

function deps(lab: Lab, notifier: FakeNotifier = new FakeNotifier()) {
  const sleep = async (ms: number): Promise<void> => lab.clock.advance(ms);
  return { notifier, wakeLauncher: new FakeLauncher(), sleep };
}

/** The slot was written a while ago, as when no Claude Code session is refreshing the credential. */
async function ageSlot(lab: Lab): Promise<void> {
  const at = new Date(lab.clock.now().getTime() - 60_000);
  await utimes(lab.slotJson, at, at);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), at, at);
  }
}

/** `b` is in the slot; every account is in the vault. */
async function ready(order: readonly string[] = ["b", "a", "c"]) {
  const lab = await setup(
    order.map((id) => ({ id, cls: "work" as const, label: `Conta ${id.toUpperCase()}` })),
  );
  const commands = new FakeCommands();
  await enable(lab, commands);
  return { lab, commands };
}

describe("priority in the unattended run", () => {
  it("given the priority account in the slot at 92% and a lighter account free, when the run goes, then nothing swaps and the decision says priority-hold (P2)", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 92);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    await store(lab, priorityFor(lab));
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).toBe("b");
    const decisions = (await readEvents(lab)).filter((event) => event.type === "auto.decision");
    expect(decisions.at(-1)).toMatchObject({ reason: "priority-hold", action: "keep" });
  });

  it("given the same case without a priority, when the run goes, then the default leaves the account (the priority is what held it)", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 92);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).not.toBe("b");
  });

  it("given the priority account blocked on its 5 h window, when the run goes, then another account takes the slot and the phase is relaying with the return time (P3)", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 100, 40, IN_2H);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    const priorityStore = await store(lab, priorityFor(lab));
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    const now = await activeId(lab);
    expect(now).not.toBe("b");
    const { priority } = await priorityStore.load();
    expect(priority).toMatchObject({ phase: PriorityPhase.Relaying, relayingTo: now });
    expect(priority?.returnAt).toBe(new Date(IN_2H * 1000).toISOString());
    const phases = (await readEvents(lab)).filter((event) => event.type === "priority.phase");
    expect(phases.at(-1)).toMatchObject({ action: "relaying" });
  });

  it("given it is relaying and the window reopened 5 minutes after the last swap, when the run goes, then the slot goes back at once and the phase is holding (P4)", async () => {
    // Given
    const { lab, commands } = await ready(["a", "b", "c"]);
    await seedUsage(lab, "a", 30);
    await seedUsage(lab, "b", 100, 40, PAST);
    await seedUsage(lab, "c", 10);
    await new AutoStateStore(lab.paths.autoStateFile).update({
      lastSwapAt: new Date(lab.clock.now().getTime() - 5 * 60_000).toISOString(),
    });
    const priorityStore = await store(
      lab,
      priorityFor(lab, {
        phase: PriorityPhase.Relaying,
        relayingTo: "a",
        returnAt: new Date(PAST * 1000).toISOString(),
      }),
    );
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).toBe("b");
    expect((await priorityStore.load()).priority?.phase).toBe(PriorityPhase.Holding);
    const swaps = (await readEvents(lab)).filter(
      (event) => event.type === "auto.decision" && event.action === "swap",
    );
    expect(swaps.at(-1)).toMatchObject({ reason: "priority-return", to: "b" });
  });

  it("given the priority account waiting for a folder it is not allowed in, when the run goes, then no swap happens and the phase says waiting/folder (P9)", async () => {
    // Given
    const { lab, commands } = await ready(["a", "b", "c"]);
    commands.openWorkSession(WORK_FOLDER);
    // b is personal: the default policy keeps personal accounts out of work folders.
    const registry = JSON.parse(await readFile(lab.paths.registryFile, "utf8")) as {
      accounts: { id: string; class: string }[];
    };
    for (const entry of registry.accounts) if (entry.id === "b") entry.class = "personal";
    const { writeFile } = await import("node:fs/promises");
    await writeFile(lab.paths.registryFile, JSON.stringify(registry));
    await seedUsage(lab, "a", 20);
    await seedUsage(lab, "b", 10);
    await seedUsage(lab, "c", 10);
    const priorityStore = await store(lab, priorityFor(lab));
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).toBe("a");
    const { priority } = await priorityStore.load();
    expect(priority).toMatchObject({ phase: PriorityPhase.Waiting, waiting: { kind: "folder" } });
    expect(priority?.waiting?.detail).toContain("policy");
  });

  it("given the guard is paused, when the run goes, then nothing swaps and the deadline stays where it was (P8)", async () => {
    // Given
    const { lab, commands } = await ready(["a", "b", "c"]);
    await seedUsage(lab, "a", 20);
    await seedUsage(lab, "b", 10);
    await seedUsage(lab, "c", 10);
    await new GuardStateStore(lab.paths.guardStateFile).save({
      ...emptyGuardState(),
      paused: {
        at: lab.clock.now().toISOString(),
        version: "9.9.9",
        reason: PauseReason.LabFailed,
        detail: "x",
      },
    });
    const state = priorityFor(lab);
    const priorityStore = await store(lab, state);
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).toBe("a");
    const { priority } = await priorityStore.load();
    expect(priority?.until).toBe(state.until);
    expect(priority?.waiting?.kind).toBe("guard");
  });
});

describe("how a priority ends in the run", () => {
  it("given the week of the priority account at 99.5%, when the run goes, then it ends as week-exhausted, is recorded, and the owner is told once (P5)", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 20, 99.5);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    const priorityStore = await store(lab, priorityFor(lab));
    const notifier = new FakeNotifier();
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab, notifier));
    await runCca(lab, commands, UNATTENDED, deps(lab, notifier));
    // Then
    expect(await priorityStore.load()).toEqual({ priority: null, invalid: false });
    expect(await priorityStore.lastEnd()).toMatchObject({
      accountId: "b",
      reason: PriorityEndReason.WeekExhausted,
    });
    const ended = (await readEvents(lab)).filter((event) => event.type === "priority.ended");
    expect(ended).toHaveLength(1);
    const notices = notifier.messages.filter((text) => text.includes("priority of Conta B ended"));
    expect(notices).toHaveLength(1);
  });

  it("given the term passed while the account is at 92%, when the run goes, then it ends as expired and the default leaves in the same run without swapping back (P6)", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 92);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    const now = lab.clock.now();
    const priorityStore = await store(
      lab,
      priorityFor(lab, { until: new Date(now.getTime() - 60_000).toISOString() }),
    );
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).not.toBe("b");
    expect((await priorityStore.lastEnd())?.reason).toBe(PriorityEndReason.Expired);
  });

  it("given the priority account left the vault, when the run goes, then it ends as login-invalid and the owner is told (P7)", async () => {
    // Given
    const { lab, commands } = await ready(["a", "b", "c"]);
    await seedUsage(lab, "a", 20);
    await seedUsage(lab, "b", 10);
    await seedUsage(lab, "c", 10);
    const swapStore = new SwapStateStore(swapStatePath(lab.paths));
    const swapState = await swapStore.load();
    const { b: _removed, ...rest } = swapState.accounts;
    await swapStore.save({ ...swapState, accounts: rest });
    const priorityStore = await store(lab, priorityFor(lab));
    const notifier = new FakeNotifier();
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab, notifier));
    // Then
    expect((await priorityStore.lastEnd())?.reason).toBe(PriorityEndReason.LoginInvalid);
    expect(notifier.messages.some((text) => text.includes("login is no longer valid"))).toBe(true);
  });

  it("given an invalid priority file, when the run goes, then it is ignored and the default decides", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 92);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(lab.paths.home, { recursive: true });
    await writeFile(lab.paths.priorityFile, "{broken");
    // When
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // Then
    expect(await activeId(lab)).not.toBe("b");
  });
});

describe("the same decision from every entry", () => {
  it("given a priorized account blocked, when the limit hook runs instead of the schedule, then the result is the same: relaying (P11)", async () => {
    // Given
    const outcomes: {
      active: string | null;
      phase: string | undefined;
      relaying: string | null | undefined;
    }[] = [];
    for (const entry of ["scheduled", "limit-hit"] as const) {
      const { lab, commands } = await ready();
      await seedUsage(lab, "b", 100, 40, IN_2H);
      await seedUsage(lab, "a", 10);
      await seedUsage(lab, "c", 10);
      const priorityStore = await store(lab, priorityFor(lab));
      await ageSlot(lab);
      // When
      if (entry === "scheduled") await runCca(lab, commands, [...UNATTENDED, "--scheduled"], deps(lab));
      else await runCommand(lab, commands, ["limit-hit", "--json"], deps(lab));
      // Then
      const { priority } = await priorityStore.load();
      outcomes.push({ active: await activeId(lab), phase: priority?.phase, relaying: priority?.relayingTo });
    }
    expect(outcomes[0]?.phase).toBe(PriorityPhase.Relaying);
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("given a priority holding its account at 92%, when the router judges the capacity, then it agrees with the run: no leaving, no slack problem", async () => {
    // Given
    const { lab, commands } = await ready();
    await seedUsage(lab, "b", 92);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "c", 10);
    await store(lab, priorityFor(lab));
    await runCca(lab, commands, UNATTENDED, deps(lab));
    // When
    const judge = new ClaudeCapacityJudge({ paths: lab.paths, clock: lab.clock, commands });
    const verdict = await judge.assess(null);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(verdict.basis).toBe("keep/priority-hold");
  });
});
