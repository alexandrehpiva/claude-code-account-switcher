import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoCliDeps, registerAutoCommands } from "../src/cli/auto-commands.js";
import { CONFIRMATION_WORD } from "../src/cli/swap-commands.js";
import {
  type AccountRecord,
  type KeychainPort,
  type Reservation,
  systemClock,
  type UsageSample,
} from "../src/core/types.js";
import {
  AutoAction,
  AutoReason,
  DEFAULT_SWITCH_THRESHOLD_PERCENT,
  decideAuto,
} from "../src/integration/auto-decision.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { RegistryStore } from "../src/registry/store.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { accountHashOf } from "../src/swap/identity.js";
import { SwapLock } from "../src/swap/lock.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { account, ForbiddenRunner, hashFor } from "./integration-support.js";
import { FakeClock, NOW } from "./registry-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

const FUTURE = "2026-12-07T20:00:00.000Z";

function sample(
  accountId: string,
  fivePercent: number | null,
  extra: Partial<UsageSample> = {},
): UsageSample {
  return {
    accountId,
    measuredAt: NOW.toISOString(),
    source: "fixture",
    fiveHourPercent: fivePercent,
    fiveHourResetsAt: fivePercent === null ? null : FUTURE,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
    ...extra,
  };
}

function stateOf(active: string | null, ids: Record<string, "parked" | "active">): SwapState {
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: Object.fromEntries(
      Object.entries(ids).map(([id, state]) => [
        id,
        {
          state: state === "active" ? VaultState.Active : VaultState.Parked,
          accountHash: hashFor(id),
          vaultObsolete: state === "active",
          label: null,
          source: SourceKind.Login,
          sourceFolder: null,
          updatedAt: "2026-12-07T12:00:00.000Z",
        },
      ]),
    ),
  };
}

interface Scenario {
  accounts?: AccountRecord[];
  active?: string | null;
  vault?: Record<string, "parked" | "active">;
  usage: UsageSample[];
  reservations?: Reservation[];
  folder?: string;
  threshold?: number;
  holder?: string;
}

function decide(scenario: Scenario) {
  const accounts = scenario.accounts ?? [account("a"), account("b"), account("c")];
  const active = scenario.active === undefined ? "a" : scenario.active;
  const vault = scenario.vault ?? { a: "active", b: "parked", c: "parked" };
  return decideAuto({
    folder: scenario.folder ?? "/projetos/livre",
    thresholdPercent: scenario.threshold ?? DEFAULT_SWITCH_THRESHOLD_PERCENT,
    views: buildAccountViews(accounts, stateOf(active, vault)),
    activeAccountId: active,
    usage: new Map(scenario.usage.map((entry) => [entry.accountId, entry])),
    policy: PROPOSED_POLICY,
    reservations: scenario.reservations ?? [],
    clock: new FakeClock(NOW),
    userHome: "/home/fake",
    ...(scenario.holder === undefined ? {} : { holder: scenario.holder }),
  });
}

describe("cca auto decision", () => {
  it("given A at 50% in the 5 h window, when it decides, then it keeps", () => {
    // When
    const decision = decide({ usage: [sample("a", 50), sample("b", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.ActiveWithinLimit);
  });

  it("given A at exactly 90% with the reset far away, when it decides, then it proposes a swap (the threshold applies with >=)", () => {
    // When
    const decision = decide({ usage: [sample("a", 90), sample("b", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.to).toBe("b");
    expect(decision.message).toContain("leaving at 90%");
  });

  it("given A at 95% in the 5 h window with the reset in 20 min, when it decides, then it stays on it until close to the limit", () => {
    // When
    const decision = decide({
      usage: [sample("a", 95, { fiveHourResetsAt: "2026-12-07T15:20:00.000Z" }), sample("b", 10)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.StayNearReset);
    expect(decision.message).toContain("reset of the 5 h window in 20 min");
    expect(decision.message).toContain("staying on it until 98%");
  });

  it("given A at 92% in the week (5 h at 10%) with the reset far away, when it decides, then the week also makes it leave", () => {
    // When
    const decision = decide({
      usage: [
        sample("a", 10, { weeklyPercent: 92, weeklyResetsAt: "2026-12-12T15:00:00.000Z" }),
        sample("b", 10),
      ],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.message).toContain("reset of the week far away");
  });

  it("given two candidates with the same headroom and different resets, when it decides, then it goes to the one that expires first", () => {
    // When
    const decision = decide({
      usage: [
        sample("a", 95),
        sample("b", 20, { fiveHourResetsAt: "2026-12-07T21:00:00.000Z" }),
        sample("c", 20, { fiveHourResetsAt: "2026-12-07T18:00:00.000Z" }),
      ],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("given A at 95% and B with headroom, when it decides, then it proposes swapping to B (the one with the most headroom)", () => {
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 30), sample("c", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.from).toBe("a");
    expect(decision.to).toBe("c");
  });

  it("given A blocked (even below the threshold) and B with headroom, when it decides, then it proposes a swap", () => {
    // When
    const decision = decide({
      usage: [sample("a", 40, { blocked: true }), sample("b", 20)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveBlocked);
    expect(decision.to).toBe("b");
  });

  it("given A above the threshold and B lighter though also above the threshold, when it decides, then it swaps to B", () => {
    // When
    const decision = decide({ usage: [sample("a", 96), sample("b", 91), sample("c", 97)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.to).toBe("b");
  });

  it("given A above the threshold and the stored accounts even fuller, when it decides, then it stays on A until the limit", () => {
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 97), sample("c", 98)] });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.message).toContain("until the limit");
  });

  it("given a candidate without a measurement, when A passes the threshold, then it does not count as headroom", () => {
    // When
    const decision = decide({ usage: [sample("a", 95)] });
    // Then
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.to).toBeNull();
  });

  it("given a threshold configured at 50, when A is at 60% and B at 20%, then it swaps", () => {
    // When
    const decision = decide({ threshold: 50, usage: [sample("a", 60), sample("b", 20)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.thresholdPercent).toBe(50);
  });

  it("given a work folder and a personal candidate, when A passes the threshold, then the policy cuts the candidate", () => {
    // Given
    const accounts = [account("a"), account("b", { class: "personal" })];
    // When
    const decision = decide({
      accounts,
      vault: { a: "active", b: "parked" },
      folder: "/home/x/work/app",
      usage: [sample("a", 99), sample("b", 5)],
    });
    // Then
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.excluded.find((entry) => entry.accountId === "b")?.reason).toContain("Not allowed");
  });

  it("given a blocked candidate, when A passes the threshold, then it is not chosen", () => {
    // When
    const decision = decide({
      usage: [sample("a", 95), sample("b", 10, { blocked: true }), sample("c", 40)],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("given a candidate reserved by another holder, when A passes the threshold, then it is skipped", () => {
    // Given
    const reservation: Reservation = {
      accountId: "b",
      holder: "agent",
      reason: "turno",
      expiresAt: "2026-12-07T16:00:00.000Z",
    };
    // When
    const decision = decide({
      usage: [sample("a", 95), sample("b", 5), sample("c", 40)],
      reservations: [reservation],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("given A reserved by another holder and above the threshold, when it decides, then it keeps it so as not to take the account away from them", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "agent",
      reason: "turno",
      expiresAt: "2026-12-07T16:00:00.000Z",
    };
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 5)], reservations: [reservation] });
    // Then
    expect(decision.reason).toBe(AutoReason.ActiveReserved);
    expect(decision.action).toBe(AutoAction.Keep);
  });

  it("given A not measured, when it decides, then it keeps it without swapping blindly", () => {
    expect(decide({ usage: [sample("b", 5)] }).reason).toBe(AutoReason.ActiveNotMeasured);
  });

  it("given the vault with no active account, when it decides, then it stays undecided and explains the step", () => {
    // When
    const decision = decide({ active: null, usage: [sample("b", 5)] });
    // Then
    expect(decision.action).toBe(AutoAction.Undecided);
    expect(decision.message).toContain("cca vault import");
  });

  it("given B being the same real account as A, when A passes the threshold, then B is not a candidate", () => {
    // Given
    const accounts = [account("a", { accountHash: "abcdef" }), account("b", { accountHash: "abcdef" })];
    // When
    const decision = decide({
      accounts,
      vault: { a: "active", b: "parked" },
      usage: [sample("a", 95), sample("b", 1)],
    });
    // Then
    expect(decision.to).toBeNull();
  });

  it("given a window reset already past, when the sample is old, then it counts as zero and keeps", () => {
    // When
    const decision = decide({
      usage: [sample("a", 99, { fiveHourResetsAt: "2026-12-07T14:00:00.000Z" }), sample("b", 5)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
  });
});

// ---------------------------------------------------------------------------------------------------------------

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

async function labWithAAndB(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  const a = lab.accounts.a;
  const b = lab.accounts.b;
  if (a === undefined || b === undefined) throw new Error("fixture");
  await lab.seedSlot(a, 1);
  const swapper = lab.swapper();
  await swapper.vault.import("a", { kind: SourceKind.Slot }, null);
  await swapper.vault.recordLogin("b", b.credential(1), b.oauthAccount, null, false);
  await new RegistryStore(lab.paths.registryFile).save([
    account("a", { accountHash: accountHashOf(a.oauthAccount) }),
    account("b", { accountHash: accountHashOf(b.oauthAccount) }),
  ]);
  return lab;
}

async function seedUsage(lab: Lab, id: string, percent: number): Promise<void> {
  await mkdir(join(lab.paths.home, "meter-input"), { recursive: true });
  await writeFile(
    join(lab.paths.home, "meter-input", `${id}.txt`),
    `anthropic-ratelimit-unified-5h-utilization: ${(percent / 100).toFixed(2)}\nanthropic-ratelimit-unified-5h-reset: 1798588800\n`,
  );
}

async function runAuto(lab: Lab, args: string[], deps: Partial<AutoCliDeps> = {}): Promise<Run> {
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerAutoCommands(program, {
    platform: "macos",
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    meterRunner: new ForbiddenRunner(),
    cwd: lab.root,
    ...deps,
  });
  await program.parseAsync(["auto", "--recent-window-ms", "0", ...args], { from: "user" });
  return result;
}

async function readEvents(lab: Lab): Promise<Record<string, unknown>[]> {
  try {
    const text = await readFile(lab.paths.eventsFile, "utf8");
    return text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("cca auto in the CLI (lab)", () => {
  it("given A at 95% and B at 20%, when it runs without --apply, then it shows the plan, swaps nothing and records an event", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 20);
    const slotBefore = await lab.readSlotCredential();
    // When
    const run = await runAuto(lab, []);
    // Then
    const text = run.out.join("\n");
    expect(text).toContain("Proposing to swap the slot to b");
    expect(text).toContain("write the incoming account's credential (b) to the slot");
    expect(text).toContain("Nothing was swapped");
    expect(await lab.readSlotCredential()).toBe(slotBefore);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
    const events = await readEvents(lab);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      type: "auto.decision",
      action: "swap",
      reason: "active-over-threshold",
      from: "a",
      to: "b",
      applied: false,
      thresholdPercent: 90,
      fiveHourPercent: 95,
    });
    expect((await stat(lab.paths.eventsFile)).mode & 0o777).toBe(0o600);
  });

  it("given A at 40%, when it runs, then it keeps and the event records keep", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 40);
    await seedUsage(lab, "b", 20);
    // When
    const run = await runAuto(lab, ["--json"]);
    // Then
    const json = JSON.parse(run.out.join("\n"));
    expect(json.decision.action).toBe("keep");
    expect(json.applied).toBe(false);
    expect((await readEvents(lab))[0]).toMatchObject({ action: "keep", reason: "active-within-limit" });
  });

  it("given --apply in the lab, when A passes the threshold, then it swaps to B, the slot changes and there are two events", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const b = lab.accounts.b;
    // When
    const run = await runAuto(lab, ["--apply"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(b?.credential(1));
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    const events = await readEvents(lab);
    expect(events.map((event) => event.type)).toEqual(["auto.decision", "auto.swap"]);
    expect(events[1]).toMatchObject({ action: "committed", applied: true, from: "a", to: "b" });
    expect(typeof events[1]?.journalId).toBe("string");
  });

  it("given another swap holding the swap lock for a moment, when --apply runs, then it queues behind it and swaps instead of refusing", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const held = await new SwapLock(join(lab.paths.home, "swap.lock"), systemClock, 600_000).acquire();
    const release = setTimeout(() => void held.release(), 300);
    // When
    const run = await runAuto(lab, ["--apply"]);
    clearTimeout(release);
    // Then
    expect(run.exitCode).toBe(0);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    expect((await readEvents(lab))[1]).toMatchObject({ action: "committed", applied: true });
  });

  it("given --threshold above the usage, when --threshold 99 is passed, then it keeps even with A at 95%", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runAuto(lab, ["--threshold", "99", "--apply"]);
    // Then
    expect(run.out.join("\n")).toContain("below the 99% threshold");
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("given an invalid threshold, when it runs, then it refuses with code 2 without recording an event", async () => {
    // Given
    const lab = await labWithAAndB();
    // When
    const run = await runAuto(lab, ["--threshold", "150"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await readEvents(lab)).toEqual([]);
  });

  it("given the real slot (backend is not a file), when it runs --apply without --live, then it refuses, the slot does not change and the event marks not-authorized", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const before = await lab.readSlotCredential();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    // When
    const run = await runAuto(lab, ["--apply"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("--live");
    expect(await lab.readSlotCredential()).toBe(before);
    const events = await readEvents(lab);
    expect(events[1]).toMatchObject({ type: "auto.swap", action: "not-authorized" });
  });

  it("given the real slot with --live and a typed confirmation, when it runs --apply, then only then does it swap (in the injected lab vault)", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const asked: string[] = [];
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => true,
      ask: async (question) => {
        asked.push(question);
        return CONFIRMATION_WORD;
      },
    };
    // When
    const run = await runAuto(lab, ["--apply", "--live"], real);
    // Then
    expect(asked).toHaveLength(1);
    expect(run.exitCode).toBe(0);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
  });

  it("given the real slot with --live but without an interactive terminal, when it runs --apply, then it refuses", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => false,
    };
    // When
    const run = await runAuto(lab, ["--apply", "--live"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("given `auto` without --apply on the real slot, when it only decides, then it asks for neither --live nor confirmation (it swaps nothing)", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    // When
    const run = await runAuto(lab, [], real);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("Proposing to swap");
  });

  it("given the decision and the swap done, when it scans events, output and the state folder, then no fictional secret appears", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runAuto(lab, ["--apply"]);
    // Then
    const events = await readFile(lab.paths.eventsFile, "utf8");
    const everything = [events, ...run.out, ...run.err].join("\n");
    for (const id of ["a", "b"]) {
      for (const secret of lab.accounts[id]?.secrets(1) ?? []) {
        expect(everything).not.toContain(secret);
      }
    }
    expect(everything).not.toMatch(/FICT-/);
  });

  it("given --measure, when the stored account has no folder, then claude -p /usage only runs for the account that opens now", async () => {
    // Given
    const lab = await labWithAAndB();
    const calls: { args: readonly string[] }[] = [];
    const meterRunner = {
      run: async (request: { args: readonly string[] }) => {
        calls.push(request);
        return "Current session: 40% used · resets Dec 7 at 6:00pm (UTC)";
      },
    };
    // When
    await runAuto(lab, ["--measure"], { meterRunner, timeZone: "UTC" });
    // Then
    expect(calls).toHaveLength(1);
  });
});

describe("recent-write window of the swap", () => {
  it("given the engine default, when it reads the constant, then it is 10 seconds", async () => {
    // Given / When
    const { DEFAULT_RECENT_WRITE_WINDOW_MS } = await import("../src/swap/constants.js");
    // Then
    expect(DEFAULT_RECENT_WRITE_WINDOW_MS).toBe(10_000);
  });

  it("given the slot written 5 s ago and no window given, when it swaps, then it refuses by the 10 s default", async () => {
    // Given
    const lab = await labWithAAndB();
    const { utimes } = await import("node:fs/promises");
    const now = lab.clock.now().getTime();
    await utimes(lab.slotJson, new Date(now - 5_000), new Date(now - 5_000));
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      const old = new Date(now - 60_000);
      await utimes(join(lab.paths.labKeychainDir, file), old, old);
    }
    const keychain: KeychainPort = lab.keychain;
    const swapper = new HotSwapper({
      paths: lab.paths,
      keychain,
      keychainAccount: KEYCHAIN_ACCOUNT,
      clock: lab.clock,
    });
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe("refused");
    expect(report.messages.join(" ")).toMatch(/the slot was written 5 s ago \(window of 10 s\)/);
  });
});

describe("cca auto decision: absolute ceiling", () => {
  it("given A at 99.6% in the 5 h window with the reset far away, when it decides, then it proposes the swap to the best alternative and says 99.6%", () => {
    // When
    const decision = decide({ usage: [sample("a", 99.6), sample("b", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.to).toBe("b");
    expect(decision.message).toContain("reached 99.6%");
  });

  it("given a threshold of 100% and A at 98%, when it decides, then the ceiling proposes the swap", () => {
    // When
    const decision = decide({ usage: [sample("a", 98), sample("b", 10)], threshold: 100 });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveAtCeiling);
    expect(decision.message).toContain("at or above the 97% ceiling");
  });
});
