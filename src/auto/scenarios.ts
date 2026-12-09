// Synthetic scenarios for `cca auto simulate --scenario`: fictional accounts and fast-moving usage, run through the
// same decision as the unattended job. Pure: no disk, no clock of its own; nothing is measured, swapped or written.
import type { AccountId, AccountRecord, UsageSample } from "../core/types.js";
import { buildAccountViews } from "../integration/slot-model.js";
import { PROPOSED_POLICY } from "../policy/schema.js";
import { SourceKind, VaultState } from "../swap/constants.js";
import { emptyState, type SwapState } from "../swap/state-store.js";
import type { AutoConfig } from "./auto-config.js";
import { type Projection, projectUsage } from "./projection.js";
import { decideUnattended, type UnattendedDecision } from "./unattended-decision.js";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
const SAMPLE_SPACING_MS = 30_000;
const HOME = "/home/user";
const ACTIVE_ID = "work-a";
const NOW_SAMPLE_COUNT = 11;

export const ScenarioName = {
  /** Five agents working in parallel on the active account, usage rising fast. */
  ParallelAgents: "parallel-agents",
  /** The active account at 99.6%, just after a swap. */
  NearCeiling: "near-ceiling",
  /** The active account blocked at 100%, just after a swap. */
  Blocked: "blocked",
} as const;
export type ScenarioName = (typeof ScenarioName)[keyof typeof ScenarioName];
export const SCENARIO_NAMES: readonly ScenarioName[] = Object.values(ScenarioName);

export interface ScenarioPoint {
  readonly at: string;
  /** 5 h window percentage of the active account. */
  readonly fiveHourPercent: number;
}

export interface ScenarioRun {
  readonly scenario: ScenarioName;
  readonly title: string;
  readonly now: string;
  /** Last swap, when the scenario has one (it would hold a swap that is not urgent). */
  readonly lastSwapAt: string | null;
  /** History of the active account's 5 h window, oldest first; the last point is the current measurement. */
  readonly points: readonly ScenarioPoint[];
  readonly activeAccountId: AccountId;
  readonly decision: UnattendedDecision;
  /** Projection details of the active account (rates and projected usage); null = not enough history. */
  readonly projection: Projection | null;
}

interface Window {
  readonly five: number;
  readonly fiveResetMs: number;
  readonly week: number;
  readonly weekResetMs: number;
  readonly blocked?: boolean;
}

function sampleOf(id: string, measuredAt: Date, now: Date, window: Window): UsageSample {
  return {
    accountId: id,
    measuredAt: measuredAt.toISOString(),
    source: "fixture",
    fiveHourPercent: window.five,
    fiveHourResetsAt: new Date(now.getTime() + window.fiveResetMs).toISOString(),
    weeklyPercent: window.week,
    weeklyResetsAt: new Date(now.getTime() + window.weekResetMs).toISOString(),
    blocked: window.blocked ?? false,
  };
}

function recordOf(id: string, accountClass: AccountRecord["class"]): AccountRecord {
  return {
    id,
    label: id,
    configDir: null,
    accountHash: id.padEnd(6, "0").slice(0, 6),
    orgName: null,
    orgType: null,
    plan: null,
    emailMasked: null,
    hasExtraUsage: null,
    class: accountClass,
    vaulted: false,
  };
}

function stateOf(records: readonly AccountRecord[]): SwapState {
  const entry = (record: AccountRecord): SwapState["accounts"][string] => ({
    state: record.id === ACTIVE_ID ? VaultState.Active : VaultState.Parked,
    accountHash: record.accountHash ?? "",
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2000-01-01T00:00:00.000Z",
  });
  return {
    ...emptyState(),
    activeAccountId: ACTIVE_ID,
    accounts: Object.fromEntries(records.map((record) => [record.id, entry(record)])),
  };
}

interface Shape {
  readonly title: string;
  /** 5 h percentages of the active account at 30 s spacing, ending at `now`. */
  readonly percents: readonly number[];
  readonly active: Window;
  readonly lastSwapMinutesAgo: number | null;
}

const ACTIVE_FIVE_RESET_MS = 2 * MS_PER_HOUR;
const ACTIVE_WEEK_RESET_MS = 3 * MS_PER_DAY;

function shapeOf(name: ScenarioName): Shape {
  if (name === ScenarioName.ParallelAgents) {
    // 3 percentage points per minute: 1.5 points every 30 s, from 55% to 70% in 5 min.
    const percents = Array.from({ length: NOW_SAMPLE_COUNT }, (_, index) => 55 + index * 1.5);
    return {
      title: "Five agents in parallel on the active account, usage rising fast (about 3 points per minute)",
      percents,
      active: { five: 70, fiveResetMs: ACTIVE_FIVE_RESET_MS, week: 40, weekResetMs: ACTIVE_WEEK_RESET_MS },
      lastSwapMinutesAgo: 20,
    };
  }
  if (name === ScenarioName.NearCeiling) {
    return {
      title: "Active account at 99.6% in the 5 h window, 2 minutes after the last swap",
      percents: [99.6],
      active: { five: 99.6, fiveResetMs: ACTIVE_FIVE_RESET_MS, week: 40, weekResetMs: ACTIVE_WEEK_RESET_MS },
      lastSwapMinutesAgo: 2,
    };
  }
  return {
    title: "Active account blocked at 100%, 1 minute after the last swap",
    percents: [100],
    active: {
      five: 100,
      fiveResetMs: ACTIVE_FIVE_RESET_MS,
      week: 40,
      weekResetMs: ACTIVE_WEEK_RESET_MS,
      blocked: true,
    },
    lastSwapMinutesAgo: 1,
  };
}

/**
 * Runs a synthetic scenario through `decideUnattended` with fictional accounts: `work-a` (active), `work-b` and
 * `personal`, both with plenty of headroom. The same `config` the job would use decides.
 */
export function runScenario(name: ScenarioName, config: AutoConfig, now: Date): ScenarioRun {
  const shape = shapeOf(name);
  const records = [recordOf(ACTIVE_ID, "work"), recordOf("work-b", "work"), recordOf("personal", "personal")];
  const history = shape.percents.map((percent, index) => {
    const at = new Date(now.getTime() - (shape.percents.length - 1 - index) * SAMPLE_SPACING_MS);
    return sampleOf(ACTIVE_ID, at, now, { ...shape.active, five: percent });
  });
  const current = history.at(-1);
  if (current === undefined) throw new Error("a scenario always has at least one measurement");
  const usage = new Map<AccountId, UsageSample>([
    [ACTIVE_ID, current],
    [
      "work-b",
      sampleOf("work-b", now, now, {
        five: 12,
        fiveResetMs: 3 * MS_PER_HOUR,
        week: 20,
        weekResetMs: 4 * MS_PER_DAY,
      }),
    ],
    [
      "personal",
      sampleOf("personal", now, now, {
        five: 40,
        fiveResetMs: 4 * MS_PER_HOUR,
        week: 60,
        weekResetMs: 5 * MS_PER_DAY,
      }),
    ],
  ]);
  const lastSwapAt =
    shape.lastSwapMinutesAgo === null
      ? null
      : new Date(now.getTime() - shape.lastSwapMinutesAgo * MS_PER_MINUTE);
  const decision = decideUnattended({
    config,
    views: buildAccountViews(records, stateOf(records)),
    activeAccountId: ACTIVE_ID,
    usage,
    policy: PROPOSED_POLICY,
    reservations: [],
    now,
    userHome: HOME,
    folders: [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt,
    history: new Map([[ACTIVE_ID, history]]),
  });
  return {
    scenario: name,
    title: shape.title,
    now: now.toISOString(),
    lastSwapAt: lastSwapAt?.toISOString() ?? null,
    points: history.map((sample) => ({
      at: sample.measuredAt,
      fiveHourPercent: sample.fiveHourPercent ?? 0,
    })),
    activeAccountId: ACTIVE_ID,
    decision,
    projection: projectUsage(current, history, config, now),
  };
}
