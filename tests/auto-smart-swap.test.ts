import { describe, expect, it } from "vitest";
import { type AutoConfig, autoConfigSchema } from "../src/auto/auto-config.js";
import { describeDuration } from "../src/auto/smart-swap.js";
import {
  DestinationTier,
  decideUnattended,
  type HarvestState,
  UnattendedAction,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import type { AccountClass, AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { formatInstant } from "../src/meter/time.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { account, hashFor } from "./integration-support.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOME = "/home/fake";
const WORK_FOLDER = "/home/fake/work/app";
const ZONE = "UTC";

/** Time as the messages print it, in the test time zone. */
function at(instant: string): string {
  return formatInstant(new Date(instant), ZONE);
}

interface Spec {
  readonly id: string;
  readonly cls?: AccountClass;
  /** false = not stored in the vault. */
  readonly vaulted?: boolean;
}

interface Window {
  readonly five?: number | null;
  readonly fiveReset?: string | null;
  readonly week?: number | null;
  readonly weekReset?: string | null;
  readonly blocked?: boolean;
  readonly measuredAt?: string;
}

interface Scenario {
  readonly now: string;
  readonly active: string;
  readonly accounts: readonly Spec[];
  readonly usage: Readonly<Record<string, Window>>;
  readonly config?: Partial<AutoConfig>;
  readonly history?: Readonly<Record<string, readonly (Window & { measuredAt: string })[]>>;
  readonly harvest?: HarvestState | null;
  readonly lastSwapAt?: string | null;
  readonly folders?: readonly string[];
  readonly reservations?: readonly Reservation[];
}

function iso(now: string, deltaMs: number): string {
  return new Date(Date.parse(now) + deltaMs).toISOString();
}

function sampleOf(id: string, now: string, window: Window): UsageSample {
  return {
    accountId: id,
    measuredAt: window.measuredAt ?? now,
    source: "fixture",
    fiveHourPercent: window.five ?? null,
    fiveHourResetsAt: window.fiveReset ?? null,
    weeklyPercent: window.week ?? null,
    weeklyResetsAt: window.weekReset ?? null,
    blocked: window.blocked ?? false,
  };
}

function stateOf(active: string, parked: readonly string[]): SwapState {
  const entry = (id: string, state: typeof VaultState.Active | typeof VaultState.Parked) => ({
    state,
    accountHash: hashFor(id),
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: {
      [active]: entry(active, VaultState.Active),
      ...Object.fromEntries(parked.map((id) => [id, entry(id, VaultState.Parked)])),
    },
  };
}

function decide(scenario: Scenario) {
  const records: AccountRecord[] = scenario.accounts.map((spec) =>
    account(spec.id, { class: spec.cls ?? "work" }),
  );
  const parked = scenario.accounts
    .filter((spec) => spec.id !== scenario.active && spec.vaulted !== false)
    .map((spec) => spec.id);
  const config = autoConfigSchema.parse({
    version: 1,
    enabled: true,
    unattended: true,
    authorizedBy: null,
    authorizedAt: null,
    preferClass: "work",
    // The scenarios were written for a 90% threshold; the default is now 85%, which the tests of the default cover.
    thresholdPercent: 90,
    // The scenarios are about order and thresholds, not the ping-pong guard (see auto-destination-gain).
    minDestinationGainPercent: 0,
    // These scenarios describe the plain exit and harvest rules; `auto-burn-expiring` covers the default (burn on).
    burnExpiring: false,
    ...scenario.config,
  });
  return decideUnattended({
    config,
    views: buildAccountViews(records, stateOf(scenario.active, parked)),
    activeAccountId: scenario.active,
    usage: new Map(
      Object.entries(scenario.usage).map(([id, window]) => [id, sampleOf(id, scenario.now, window)]),
    ),
    policy: PROPOSED_POLICY,
    reservations: scenario.reservations ?? [],
    now: new Date(scenario.now),
    userHome: HOME,
    folders: scenario.folders ?? [],
    foldersUnknown: false,
    timeZone: ZONE,
    lastSwapAt:
      scenario.lastSwapAt === undefined || scenario.lastSwapAt === null
        ? null
        : new Date(scenario.lastSwapAt),
    history: new Map(
      Object.entries(scenario.history ?? {}).map(([id, points]) => [
        id,
        points.map((point) => sampleOf(id, scenario.now, point)),
      ]),
    ),
    ...(scenario.harvest === undefined ? {} : { harvest: scenario.harvest }),
  });
}

const PERSONAL_NOW = "2026-12-09T09:30:21.000Z";
const PERSONAL_ACCOUNTS: readonly Spec[] = [
  { id: "personal", cls: "personal" },
  { id: "work-a" },
  { id: "work-b", vaulted: false },
  { id: "dev-a" },
];
function personalScenario(five: Window, extra: Partial<Scenario> = {}): Scenario {
  return {
    now: PERSONAL_NOW,
    active: "personal",
    accounts: PERSONAL_ACCOUNTS,
    usage: {
      personal: { ...five, week: 35, weekReset: "2026-12-15T00:00:00.000Z" },
      "work-a": {
        five: 2,
        fiveReset: "2026-12-09T14:30:00.000Z",
        week: 93,
        weekReset: "2026-12-13T00:00:00.000Z",
      },
      "dev-a": { five: 0, week: 100, weekReset: "2026-12-10T13:00:00.000Z" },
    },
    lastSwapAt: "2026-12-09T08:00:00.000Z",
    ...extra,
  };
}

const PERSONAL_HISTORY = [
  { five: 91, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:04:48.000Z" },
  { five: 94, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:09:57.000Z" },
  { five: 94, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:15:04.000Z" },
  { five: 96, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:20:10.000Z" },
  { five: 97, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:25:15.000Z" },
];

describe("smart swap: realistic cases", () => {
  it("given the personal account at 97% in the 5 h window with the reset far away and work-a at 93% in the week, when it decides, then it leaves at the threshold to work-a and explains the far reset", () => {
    // Given
    const scenario = personalScenario({ five: 97, fiveReset: "2026-12-09T12:10:00.000Z" });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-a");
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.FiveHour,
      nearReset: false,
      exitAtPercent: 90,
      projectedPercent: null,
    });
    expect(decision.message).toContain(
      `reset of the 5 h window far away (${at("2026-12-09T12:10:00.000Z")}): leaving at 90%`,
    );
    expect(decision.message).toContain(
      `Swapping to work-a: headroom of 7% that expires in 3 days (${at(WEEK_ENDS)})`,
    );
    expect(decision.excluded.map((entry) => entry.accountId).sort()).toEqual(["dev-a", "work-b"]);
  });

  it("given the same personal account with the 5 h reset in 20 min and the real rising history, when it decides, then it leaves by the projection before overflowing", () => {
    // Given
    const scenario = personalScenario(
      { five: 97, fiveReset: "2026-12-09T09:50:00.000Z" },
      { history: { personal: PERSONAL_HISTORY } },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(decision.to).toBe("work-a");
    expect(decision.plan?.nearReset).toBe(true);
    expect(decision.plan?.exitAtPercent).toBe(98);
    expect(decision.plan?.projectedPercent).toBeGreaterThanOrEqual(100);
    expect(decision.message).toContain("at the pace of the latest measurements it reaches");
    expect(decision.message).toContain("leaving before it overflows");
  });

  it("given the same state without history, when it decides, then it stays on the personal account until close to the limit (StayNearReset)", () => {
    // Given
    const scenario = personalScenario({ five: 97, fiveReset: "2026-12-09T09:50:00.000Z" });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan?.projectedPercent).toBeNull();
    expect(decision.message).toContain(
      `reset of the 5 h window in 19 min (${at("2026-12-09T09:50:00.000Z")}): staying on it until 98%`,
    );
  });
});

const WEEK_LIMIT_ACCOUNTS: readonly Spec[] = [
  { id: "work-a" },
  { id: "work-b" },
  { id: "personal", cls: "personal" },
  { id: "dev-a" },
];
function weekLimitScenario(now: string, extra: Partial<Scenario> = {}): Scenario {
  return {
    now,
    active: "work-a",
    accounts: WEEK_LIMIT_ACCOUNTS,
    usage: {
      "work-a": {
        five: 16,
        fiveReset: "2026-12-09T14:30:00.000Z",
        week: 95,
        weekReset: "2026-12-13T00:00:00.000Z",
      },
      "work-b": { five: 0, week: 0, weekReset: "2026-12-16T12:00:00.000Z" },
      personal: {
        five: 100,
        fiveReset: "2026-12-09T12:10:00.000Z",
        week: 38,
        weekReset: "2026-12-15T00:00:00.000Z",
        blocked: true,
      },
      "dev-a": { five: 0, week: 100, weekReset: "2026-12-10T13:00:00.000Z" },
    },
    lastSwapAt: "2026-12-09T08:00:00.000Z",
    ...extra,
  };
}

describe("smart swap: weekly window far from its reset", () => {
  it("given work-a at 95% in the week with the reset far away and work-b free, when it decides, then it swaps to work-b at the threshold", () => {
    // Given
    const scenario = weekLimitScenario("2026-12-09T12:03:50.000Z");
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-b");
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: false });
    expect(decision.message).toContain(`reset of the week far away (${at(WEEK_ENDS)}): leaving at 90%`);
  });

  it("given the same state at 12:10:30 (the personal 5 h window reset) and the policy accepting the personal account, when it decides, then it goes to the personal account, which expires before work-b", () => {
    // Given
    const scenario = weekLimitScenario("2026-12-09T12:10:30.000Z");
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("personal");
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["personal", "work-b"]);
    expect(decision.ranking[0]?.slackExpiresAt?.toISOString()).toBe("2026-12-15T00:00:00.000Z");
  });

  it("given the same state with a session in a work folder that the policy denies to the personal account, when it decides, then it goes to work-b", () => {
    // Given
    const scenario = weekLimitScenario("2026-12-09T12:10:30.000Z", { folders: [WORK_FOLDER] });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("work-b");
    expect(decision.excluded.find((entry) => entry.accountId === "personal")?.reason).toContain("policy");
  });
});

const SAT_NOW = "2026-12-12T18:00:00.000Z";
const SAT_ACCOUNTS: readonly Spec[] = [{ id: "work-b" }, { id: "work-a" }];
const WEEK_ENDS = "2026-12-13T00:00:00.000Z";
const HARVEST: HarvestState = {
  harvestedAccountId: "work-a",
  returnToAccountId: "work-b",
  weekResetsAt: WEEK_ENDS,
};

function saturday(extra: Partial<Scenario> = {}): Scenario {
  return {
    now: SAT_NOW,
    active: "work-b",
    accounts: SAT_ACCOUNTS,
    usage: {
      "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
    },
    lastSwapAt: "2026-12-12T10:00:00.000Z",
    ...extra,
  };
}

describe("smart swap: harvesting an expiring leftover (Saturday evening)", () => {
  it("given a free active account and another account with 6% leftover in the week that resets in 6 h, when it decides, then it harvests the leftover", () => {
    // When
    const decision = decide(saturday());
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.HarvestExpiring);
    expect(decision.to).toBe("work-a");
    expect(decision.ranking[0]).toMatchObject({ accountId: "work-a", tier: DestinationTier.Harvest });
    expect(decision.ranking[0]?.slackExpiresAt?.toISOString()).toBe(WEEK_ENDS);
    expect(decision.message).toContain(
      `account work-a has 6% leftover in the week, which resets in 6 h (${at(WEEK_ENDS)}): will spend the leftover before it expires and then go back to work-b`,
    );
  });

  it("given a harvest in progress and work-a at 97% in the week with the reset in 4 h, when it decides, then it stays on it (StayNearReset)", () => {
    // Given
    const now = "2026-12-12T20:00:00.000Z";
    const scenario = saturday({
      now,
      active: "work-a",
      accounts: [{ id: "work-a" }, { id: "work-b" }],
      usage: {
        "work-a": { five: 10, fiveReset: "2026-12-12T23:00:00.000Z", week: 97, weekReset: WEEK_ENDS },
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      },
      harvest: HARVEST,
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: true });
  });

  it("given work-a at 98% in the week (the leftover is gone), when it decides, then it leaves for work-b", () => {
    // Given
    const scenario = saturday({
      now: "2026-12-12T20:30:00.000Z",
      active: "work-a",
      usage: {
        "work-a": { five: 10, fiveReset: "2026-12-12T23:00:00.000Z", week: 98, weekReset: WEEK_ENDS },
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      },
      harvest: HARVEST,
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-b");
  });

  const AFTER_RESET = {
    now: "2026-12-13T00:05:00.000Z",
    active: "work-a",
    usage: {
      "work-a": { five: 20, fiveReset: "2026-12-13T03:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
      "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
    },
    harvest: HARVEST,
  } as const;

  it("given the work-a week reset, when it decides, then it goes back to work-b (HarvestReturn)", () => {
    // When
    const decision = decide(saturday({ ...AFTER_RESET, lastSwapAt: "2026-12-12T20:00:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.HarvestReturn);
    expect(decision.to).toBe("work-b");
  });

  it("given the same case with the last swap 10 min ago, when it decides, then it waits for the minimum interval", () => {
    // When
    const decision = decide(saturday({ ...AFTER_RESET, lastSwapAt: "2026-12-12T23:55:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
  });

  it("given the origin account unusable (blocked) after the reset, when it decides, then it stays and follows the normal rule", () => {
    // Given
    const scenario = saturday({
      ...AFTER_RESET,
      lastSwapAt: "2026-12-12T20:00:00.000Z",
      usage: {
        "work-a": { five: 20, fiveReset: "2026-12-13T03:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
        "work-b": { five: 100, fiveReset: "2026-12-13T03:00:00.000Z", week: 3 },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.to).toBeNull();
    expect(decision.message).toContain("below the 90% threshold");
  });

  it("given work-a at 98% with 2% headroom (harvested and exhausted), when the free active account decides, then it does not harvest it again", () => {
    // Given
    const scenario = saturday({
      usage: {
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
        "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 98, weekReset: WEEK_ENDS },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.excluded.find((entry) => entry.accountId === "work-a")?.reason).toContain(
      "headroom of 2%",
    );
  });

  it("given work-a with the new week (1%, reset on Dec 20), when the free active account decides, then it is not a harvest", () => {
    // Given
    const scenario = saturday({
      now: "2026-12-13T00:10:00.000Z",
      usage: {
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
        "work-a": {
          five: 10,
          fiveReset: "2026-12-13T03:00:00.000Z",
          week: 1,
          weekReset: "2026-12-20T00:00:00.000Z",
        },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.ranking[0]?.tier).toBe(DestinationTier.BelowThreshold);
  });

  it("given the active account harvesting its own week (resets in 5 h with 15% leftover), when another has a harvest, then it does not harvest another", () => {
    // Given
    const scenario = saturday({
      active: "work-b",
      usage: {
        "work-b": { five: 0, week: 85, weekReset: "2026-12-12T23:00:00.000Z" },
        "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.ranking[0]?.tier).toBe(DestinationTier.Harvest);
  });

  it("given a possible harvest and the last swap 10 min ago, when it decides, then it waits for the minimum interval and says it can harvest", () => {
    // When
    const decision = decide(saturday({ lastSwapAt: "2026-12-12T17:50:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
    expect(decision.message).toContain("Can harvest: account work-a has 6% leftover in the week");
  });

  it("given a possible harvest and the active account reserved by another holder, when it decides, then it does not take the active account away", () => {
    // Given
    const reservation: Reservation = {
      accountId: "work-b",
      holder: "other-session",
      reason: "",
      expiresAt: iso(SAT_NOW, HOUR),
    };
    // When
    const decision = decide(saturday({ reservations: [reservation] }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });
});

const NOW = "2026-12-09T12:00:00.000Z";
const FAR = iso(NOW, 5 * DAY);
const OTHER_FAR = iso(NOW, 6 * DAY);

function pair(active: Window, other: Window, extra: Partial<Scenario> = {}): Scenario {
  return {
    now: NOW,
    active: "a",
    accounts: [{ id: "a" }, { id: "b" }],
    usage: { a: active, b: other },
    lastSwapAt: iso(NOW, -3 * HOUR),
    ...extra,
  };
}

describe("smart swap: exit plan edge cases", () => {
  it("given the 5 h window at 95% resetting in 20 min and the week at 92% with a far reset, when it decides, then it leaves at the threshold (the week holds)", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 20 * MIN), week: 92, weekReset: FAR },
      { five: 5, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: false });
  });

  it("given the week at 95% resetting in 2 h and the 5 h window at 60%, when it decides, then it stays (StayNearReset)", () => {
    // Given
    const scenario = pair(
      { five: 60, fiveReset: iso(NOW, 3 * HOUR), week: 95, weekReset: iso(NOW, 2 * HOUR) },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.Week,
      nearReset: true,
      exitAtPercent: 98,
    });
  });

  it("given the 5 h window at 95% resetting in 3 h and the week at 96% resetting in 10 min, when it decides, then it leaves (the 5 h window holds and is far away)", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 96, weekReset: iso(NOW, 10 * MIN) },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.FiveHour, nearReset: false });
  });

  it("given the active account at 98% with the reset near, when it decides, then it leaves by the ceiling and the sentence mentions the ceiling", () => {
    // Given
    const scenario = pair(
      { five: 98, fiveReset: iso(NOW, 20 * MIN), week: 10, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.message).toContain("reset of the 5 h window in 20 min");
    expect(decision.message).toContain("reached the 98% ceiling");
  });

  it("given the active account below the threshold and no harvest, when it decides, then it keeps it and says when it leaves", () => {
    // Given
    const scenario = pair(
      { five: 40, fiveReset: iso(NOW, 3 * HOUR), week: 30, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.message).toContain("leaving at 90%");
    expect(decision.plan?.exitAtPercent).toBe(90);
  });

  it("given the active account blocked within the minimum interval, when it decides, then it swaps anyway", () => {
    // Given
    const scenario = pair(
      { five: 100, fiveReset: iso(NOW, HOUR), week: 20, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
      { lastSwapAt: iso(NOW, -MIN) },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.Blocked,
      nearReset: false,
      exitAtPercent: 90,
      projectedPercent: null,
    });
  });

  it("given the active account blocked and no candidate, when it decides, then it waits", () => {
    // Given
    const scenario = pair(
      { five: 100, fiveReset: iso(NOW, HOUR), week: 20, weekReset: FAR },
      { five: 100, fiveReset: iso(NOW, 2 * HOUR), week: 20, weekReset: FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Wait);
    expect(decision.reason).toBe(UnattendedReason.NoCandidate);
    expect(decision.ranking).toEqual([]);
    expect(decision.comebackAt?.toISOString()).toBe(iso(NOW, HOUR));
  });
});

describe("smart swap: usage pace projection", () => {
  const ACTIVE = { five: 85, fiveReset: iso(NOW, 2 * HOUR), week: 10, weekReset: FAR };
  const OTHER = { five: 5, week: 10, weekReset: OTHER_FAR };

  it("given 70% 10 min ago and 85% now in the same period, when it decides, then it projects 100% and leaves before overflowing", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: ACTIVE.fiveReset, measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    // 1.5 pp/min times the 1.25 safety factor, over the 10 min horizon: 85 + 18.75
    expect(decision.plan?.projectedPercent).toBeCloseTo(103.75, 5);
    expect(decision.message).toContain(
      "at the pace of the latest measurements it reaches 104% in 10 min (about 8 min to 100%): leaving before it overflows",
    );
  });

  it("given the earlier point from another period of the window (another reset), when it decides, then it ignores the point and does not project", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: iso(NOW, -3 * HOUR), measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.plan?.projectedPercent).toBeNull();
  });

  it("given the earlier point outside the 30 min lookback, when it decides, then it ignores the point", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: ACTIVE.fiveReset, measuredAt: iso(NOW, -40 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.plan?.projectedPercent).toBeNull();
  });

  it("given the reset in 3 min and a pace that would overflow in 10 min, when it decides, then the projection stops at the reset and the active account stays", () => {
    // Given
    const reset = iso(NOW, 3 * MIN);
    const active = { five: 97, fiveReset: reset, week: 10, weekReset: FAR };
    const history = { a: [{ five: 93, fiveReset: reset, measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(active, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    // 0.4 pp/min times the 1.25 safety factor, over the 3 min left to the reset: 97 + 1.5
    expect(decision.plan?.projectedPercent).toBeCloseTo(98.5, 5);
  });
});

describe("smart swap: destination order and candidates", () => {
  it("given several candidates above the threshold with different resets, when the active account leaves, then it goes to the one that expires first and is lighter than the active account", () => {
    // Given
    const scenario: Scenario = {
      now: NOW,
      active: "a",
      accounts: [{ id: "a" }, { id: "x" }, { id: "y" }],
      usage: {
        a: { five: 5, week: 95, weekReset: FAR },
        x: { five: 5, week: 93, weekReset: iso(NOW, 4 * DAY) },
        y: { five: 5, week: 94, weekReset: iso(NOW, 2 * DAY) },
      },
      lastSwapAt: iso(NOW, -3 * HOUR),
    };
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("y");
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["y", "x"]);
  });

  it("given candidates above the threshold that are heavier than the active account, when the active account leaves at the threshold, then it stays on it (NoLighterAccount)", () => {
    // Given
    const scenario: Scenario = {
      now: NOW,
      active: "a",
      accounts: [{ id: "a" }, { id: "x" }],
      usage: { a: { five: 5, week: 91, weekReset: FAR }, x: { five: 5, week: 94, weekReset: OTHER_FAR } },
      lastSwapAt: iso(NOW, -3 * HOUR),
    };
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.ranking).toHaveLength(1);
  });

  it("given a candidate with 3% headroom, when the active account leaves, then it is excluded with the reason and the numbers", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: FAR },
      { five: 5, week: 97, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.excluded).toEqual([
      { accountId: "b", reason: "headroom of 3%, below the 5% minimum to receive the slot" },
    ]);
  });

  it("given an unmeasured candidate, when the active account leaves, then it is never a candidate", () => {
    // Given
    const scenario = pair({ five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: FAR }, {});
    const unmeasured: Scenario = { ...scenario, usage: { a: scenario.usage.a ?? {} } };
    // When
    const decision = decide(unmeasured);
    // Then
    expect(decision.ranking).toEqual([]);
    expect(decision.excluded).toEqual([{ accountId: "b", reason: "usage not measured" }]);
  });
});

describe("smart swap: return to the preferred class", () => {
  const personalActive = (preferredExpiresInDays: number, activeWeekResetDays: number): Scenario => ({
    now: NOW,
    active: "p",
    accounts: [{ id: "p", cls: "personal" }, { id: "w" }],
    usage: {
      p: {
        five: 10,
        fiveReset: iso(NOW, 3 * HOUR),
        week: 30,
        weekReset: iso(NOW, activeWeekResetDays * DAY),
      },
      w: { five: 5, week: 60, weekReset: iso(NOW, preferredExpiresInDays * DAY) },
    },
    lastSwapAt: iso(NOW, -3 * HOUR),
  });

  it("given the active account's headroom expiring before the preferred one's, when it decides, then it does not go back", () => {
    // When: the personal active account has its worst window (week 30%) expiring in 2 days; the preferred one in 4
    const decision = decide(personalActive(4, 2));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given the preferred account's headroom expiring before the active one's, when it decides, then it goes back", () => {
    // When
    const decision = decide(personalActive(2, 5));
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(decision.to).toBe("w");
  });
});

describe("smart swap: duration in English", () => {
  it("given durations from seconds to days, when it describes them, then it uses min, h and days", () => {
    // When / Then
    expect(describeDuration(30_000)).toBe("less than 1 min");
    expect(describeDuration(18 * MIN)).toBe("18 min");
    expect(describeDuration(6 * HOUR)).toBe("6 h");
    expect(describeDuration(5 * DAY + 14 * HOUR)).toBe("5 days");
    expect(describeDuration(DAY)).toBe("1 day");
  });
});
