// Synthetic scenarios for `cca auto simulate --scenario`: fictional accounts and fast-moving usage, run through the
// same decision as the unattended job. Pure: no disk, no clock of its own; nothing is measured, swapped or written.

import { Origin } from "../core/origin.js";
import type { AccountId, AccountRecord, UsageSample } from "../core/types.js";
import { buildAccountViews } from "../integration/slot-model.js";
import { PROPOSED_POLICY } from "../policy/schema.js";
import { SourceKind, VaultState } from "../swap/constants.js";
import { emptyState, type SwapState } from "../swap/state-store.js";
import type { AutoConfig } from "./auto-config.js";
import { decideWithPriority } from "./priority-decision.js";
import { PriorityPhase, type PriorityState } from "./priority-store.js";
import { type Projection, projectUsage } from "./projection.js";
import { runTimeline, type SwapOutcomeFn, type TimelineRun, type TimelineSpec } from "./timeline.js";
import { decideUnattended, type UnattendedDecision, type UnattendedInput } from "./unattended-decision.js";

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
  /** Active at 90% with 15 agents; if the swap does not commit, it is blocked at 100% five minutes later. */
  Incident90To100: "incident-90-to-100",
  /** 15 agents on a small-window plan: the emptiest destination by percentage lasts minutes; a larger window lasts. */
  ProExhausting: "pro-exhausting",
  /** Preferred class has plenty of headroom; the active account is at 43% and rising fast, 12 minutes after a swap. */
  Rising43: "rising-43",
  /** Every account blocked, the first returns in about 10 minutes: the checks follow the return and the swap lands right after it. */
  IncidentAllBlockedThenRestore: "incident-all-blocked-then-restore",
  /** Active at 92% with agents in parallel and a reset far away; a candidate with plenty of headroom must receive the slot before the block. */
  CandidateIgnoredBeforeBlock: "candidate-ignored-before-block",
  /** Active Max account stopped at 97% with twelve agents open; a freshly reset Pro window that its owner burns at about 8 points per minute. */
  ProBurstAfterSwap: "pro-burst-after-swap",
  /**
   * The personal account's week (88% used) resets soon: it is spent to the end, the slot moves out only when its 5 h
   * window blocks it, comes back when that window reopens, and the normal rule resumes after the weekly reset.
   */
  BurnExpiring: "burn-expiring",
  /** Account B holds a priority and sits at 92%: the default would leave at 85%, the priority keeps it. */
  PriorityHold: "priority-hold",
  /** The priority account's 5 h window is full with the deadline and the week left: the default uses another account. */
  PriorityRelay: "priority-relay",
  /** The slot is on another account while the priority is relaying; its window reopens and the slot goes back at once. */
  PriorityReturn: "priority-return",
  /** The week of the priority account runs out: the priority ends and the default decides. */
  PriorityWeekExhausted: "priority-week-exhausted",
  /** The priority's deadline passes while the account is above the threshold: it ends and the default leaves in the same evaluation. */
  PriorityExpired: "priority-expired",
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
  /** Timeline of decisions over simulated minutes (the decision above is its first step); only in timeline scenarios. */
  readonly timeline?: TimelineRun;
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
  // Timeline scenarios never reach here (see TIMELINE_SPECS).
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

const WORK_A = "work-a";
const WORK_B = "work-b";
const WORK_C = "work-c";
const PERSONAL = "personal";
const WEEK_RESET_MINUTES = 4 * 24 * 60;

function simAccount(
  id: string,
  accountClass: AccountRecord["class"],
  plan: string,
  size: number,
  fivePercent: number,
  fiveResetMinutes: number,
  weekPercent = 30,
  profile?: TimelineSpec["accounts"][number]["profile"],
): TimelineSpec["accounts"][number] {
  return {
    ...(profile === undefined ? {} : { profile }),
    id,
    class: accountClass,
    plan,
    size,
    fivePercent,
    fiveResetMinutes,
    weekPercent,
    weekResetMinutes: WEEK_RESET_MINUTES,
  };
}

/** What a priority scenario starts from, in minutes relative to minute 0. */
interface PriorityStart {
  readonly accountId: AccountId;
  readonly startedMinutes: number;
  readonly untilMinutes: number;
  readonly phase: PriorityState["phase"];
  readonly relayingTo?: AccountId;
}

/**
 * The decision of a priority scenario: the default decision, then the priority on top of it, with the priority state
 * kept across the steps of the run (it ends, and its phase follows what the decision saw).
 */
function priorityDecider(
  start: PriorityStart,
): (now: Date) => (input: UnattendedInput) => UnattendedDecision {
  return (now) => {
    const at = (minutes: number): string => new Date(now.getTime() + minutes * MS_PER_MINUTE).toISOString();
    let priority: PriorityState | null = {
      accountId: start.accountId,
      startedAt: at(start.startedMinutes),
      until: at(start.untilMinutes),
      stopAtPercent: 100,
      phase: start.phase,
      phaseSince: at(start.startedMinutes),
      waiting: null,
      relayingTo: start.relayingTo ?? null,
      returnAt: null,
      origin: Origin.ManualAuto,
    };
    return (input) => {
      const base = decideUnattended(input);
      const outcome = decideWithPriority({ input, base, priority, guardPaused: false });
      if (outcome.end !== null) priority = null;
      else if (priority !== null && outcome.phase !== null) priority = { ...priority, ...outcome.phase };
      return outcome.decision;
    };
  };
}

/** Scenarios that play out over simulated minutes (see timeline.ts). Sizes are tokens per percentage point. */
const TIMELINE_SPECS: Readonly<Partial<Record<ScenarioName, TimelineSpec>>> = {
  [ScenarioName.BurnExpiring]: {
    title:
      "The personal account (Pro) has 12% of its week left, resetting in 2 h 30 min, and its 5 h window is at 7%; two work accounts have plenty of room. It is spent to the block (about 30 min), the slot moves to the best work account, comes back when the 5 h window reopens (1 h 30 min in), and after the weekly reset the normal rule applies",
    accounts: [
      {
        ...simAccount(PERSONAL, "personal", "pro", 1, 7, 90, 88),
        weekResetMinutes: 150,
      },
      simAccount(WORK_A, "work", "max", 5, 30, 240, 30),
      simAccount(WORK_B, "work", "max", 5, 45, 240, 40),
    ],
    activeId: PERSONAL,
    // 3 points per minute on the Pro window until it reopens, then a light load.
    load: (minute) => (minute < 90 ? 3 : 0.5),
    historyMinutes: 10,
    lastSwapMinutesAgo: 60,
    durationMinutes: 160,
    scheduled: true,
  },
  [ScenarioName.PriorityHold]: {
    title:
      "Work B holds a priority for 4 more hours and sits at 92% of its 5 h window, rising slowly; the default rule would leave it at 85%, the priority keeps it in the slot",
    accounts: [
      simAccount(WORK_B, "work", "max", 5, 92, 150, 40),
      simAccount(WORK_A, "work", "max", 5, 10, 240, 20),
      simAccount(PERSONAL, "personal", "pro", 1, 30, 240, 20),
    ],
    activeId: WORK_B,
    load: () => 1,
    historyMinutes: 10,
    lastSwapMinutesAgo: 60,
    durationMinutes: 8,
    decider: priorityDecider({
      accountId: WORK_B,
      startedMinutes: -60,
      untilMinutes: 240,
      phase: PriorityPhase.Holding,
    }),
  },
  [ScenarioName.PriorityRelay]: {
    title:
      "Work B holds a priority with 3 hours and most of its week left, and its 5 h window is full (blocked, reopens in 90 min): the default rule uses another account, the priority stays recorded as relaying",
    accounts: [
      simAccount(WORK_B, "work", "max", 5, 100, 90, 40),
      simAccount(WORK_A, "work", "max", 5, 30, 240, 20),
      simAccount(PERSONAL, "personal", "pro", 1, 50, 240, 30),
    ],
    activeId: WORK_B,
    load: () => 0,
    historyMinutes: 10,
    lastSwapMinutesAgo: 120,
    durationMinutes: 5,
    decider: priorityDecider({
      accountId: WORK_B,
      startedMinutes: -120,
      untilMinutes: 180,
      phase: PriorityPhase.Holding,
    }),
  },
  [ScenarioName.PriorityReturn]: {
    title:
      "The slot is on work-a while the priority of work B is relaying; B's 5 h window reopens in 6 minutes and, 5 minutes after the last swap, the slot goes back to it without waiting for the minimum interval",
    accounts: [
      simAccount(WORK_A, "work", "max", 5, 30, 240, 20),
      simAccount(WORK_B, "work", "max", 5, 100, 6, 40),
      simAccount(PERSONAL, "personal", "pro", 1, 50, 240, 30),
    ],
    activeId: WORK_A,
    load: () => 0.5,
    historyMinutes: 10,
    lastSwapMinutesAgo: 5,
    durationMinutes: 10,
    decider: priorityDecider({
      accountId: WORK_B,
      startedMinutes: -180,
      untilMinutes: 120,
      phase: PriorityPhase.Relaying,
      relayingTo: WORK_A,
    }),
  },
  [ScenarioName.PriorityWeekExhausted]: {
    title:
      "Work B holds a priority and its week is at 99.4%: the account cannot come back before the weekly renewal, so the priority ends and the default rule decides from the slot",
    accounts: [
      simAccount(WORK_B, "work", "max", 5, 50, 150, 99.4),
      simAccount(WORK_A, "work", "max", 5, 10, 240, 20),
      simAccount(PERSONAL, "personal", "pro", 1, 30, 240, 20),
    ],
    activeId: WORK_B,
    load: () => 0,
    historyMinutes: 10,
    lastSwapMinutesAgo: 60,
    durationMinutes: 3,
    decider: priorityDecider({
      accountId: WORK_B,
      startedMinutes: -60,
      untilMinutes: 240,
      phase: PriorityPhase.Holding,
    }),
  },
  [ScenarioName.PriorityExpired]: {
    title:
      "Work B holds a priority that ends in 6 minutes and is at 80% rising a point a minute: held above the threshold until the deadline, then it ends without swapping back and the default rule leaves in the same evaluation",
    accounts: [
      simAccount(WORK_B, "work", "max", 5, 80, 240, 40),
      simAccount(WORK_A, "work", "max", 5, 10, 240, 20),
      simAccount(PERSONAL, "personal", "pro", 1, 30, 240, 20),
    ],
    activeId: WORK_B,
    load: () => 5,
    historyMinutes: 10,
    lastSwapMinutesAgo: 90,
    durationMinutes: 8,
    decider: priorityDecider({
      accountId: WORK_B,
      startedMinutes: -120,
      untilMinutes: 6,
      phase: PriorityPhase.Holding,
    }),
  },
  [ScenarioName.Incident90To100]: {
    title:
      "Fifteen agents on a small-window account: 90% now, rising 2 points per minute; if the swap does not commit, it is blocked at 100% five minutes later",
    accounts: [
      simAccount(WORK_A, "work", "pro", 1, 90, 120),
      simAccount(WORK_B, "work", "max", 5, 30, 180),
      simAccount(PERSONAL, "personal", "pro", 1, 40, 240),
    ],
    activeId: WORK_A,
    load: () => 2,
    historyMinutes: 10,
    lastSwapMinutesAgo: 40,
    durationMinutes: 6,
    // The swap is refused (not committed) for the first five minutes, then goes through.
    defaultOutcome: (_decision, minute) => minute >= 5,
  },
  [ScenarioName.ProExhausting]: {
    title:
      "Fifteen agents (6 points per minute on a Pro window); the emptiest destination by percentage has a small window, the other a window five times larger",
    accounts: [
      simAccount(WORK_A, "work", "pro", 1, 91, 120),
      simAccount(PERSONAL, "personal", "pro", 1, 20, 60, 5),
      simAccount(WORK_B, "work", "max", 5, 40, 180),
    ],
    activeId: WORK_A,
    load: () => 6,
    historyMinutes: 10,
    lastSwapMinutesAgo: 45,
    durationMinutes: 0,
  },
  [ScenarioName.Rising43]: {
    title:
      "Active account (not of the preferred class) at 43% and rising 4 points per minute, 12 minutes after the last swap; an account of the preferred class has plenty of headroom",
    accounts: [
      simAccount(PERSONAL, "personal", "pro", 1, 43, 150),
      simAccount(WORK_A, "work", "pro", 1, 60, 150, 5),
      simAccount(WORK_B, "work", "pro", 1, 15, 150, 5),
    ],
    activeId: PERSONAL,
    load: () => 4,
    historyMinutes: 10,
    lastSwapMinutesAgo: 12,
    durationMinutes: 0,
  },
  [ScenarioName.IncidentAllBlockedThenRestore]: {
    title:
      "Four accounts, all blocked at 100%; the first (work-b) returns in 10 min 15 s. The checks follow the return instead of a fixed 300 s, and the swap lands on the first check after it, less than a minute later",
    accounts: [
      simAccount(WORK_A, "work", "max", 5, 100, 25),
      simAccount(WORK_B, "work", "max", 5, 100, 10.25),
      simAccount(WORK_C, "work", "max", 5, 100, 40),
      simAccount(PERSONAL, "personal", "pro", 1, 100, 60),
    ],
    activeId: WORK_A,
    load: () => 0,
    historyMinutes: 10,
    lastSwapMinutesAgo: 40,
    durationMinutes: 12,
    scheduled: true,
  },
  [ScenarioName.CandidateIgnoredBeforeBlock]: {
    title:
      "Active account at 92% of the 5 h window, rising 3 points per minute with agents in parallel, its reset far away; work-b has 33% of the week and 1% of the window (plenty of headroom) and must receive the slot before the block",
    accounts: [
      simAccount(WORK_A, "work", "max", 5, 92, 150),
      simAccount(WORK_B, "work", "max", 5, 1, 240, 33),
      simAccount(WORK_C, "work", "max", 5, 100, 90),
      simAccount(PERSONAL, "personal", "pro", 1, 60, 120),
    ],
    activeId: WORK_A,
    load: () => 15,
    historyMinutes: 10,
    lastSwapMinutesAgo: 45,
    durationMinutes: 0,
  },
  [ScenarioName.ProBurstAfterSwap]: {
    title:
      "Active Max account stopped at 97% (week at 93%) with twelve agents open; a Pro window just reset whose own burn profile is about 8 points per minute, and a Max account with its week at 70%",
    accounts: [
      simAccount(WORK_A, "work", "max", 5, 97, 30, 93),
      simAccount(PERSONAL, "personal", "pro", 1, 0, 300, 20, { p90PerMinute: 8, observations: 8 }),
      simAccount(WORK_B, "work", "max", 5, 20, 180, 70),
    ],
    activeId: WORK_A,
    load: () => 0,
    historyMinutes: 10,
    lastSwapMinutesAgo: 40,
    durationMinutes: 0,
    folders: Array.from({ length: 12 }, (_, index) => `${HOME}/projects/app-${index + 1}`),
  },
};

function runTimelineScenario(
  name: ScenarioName,
  spec: TimelineSpec,
  config: AutoConfig,
  now: Date,
  outcome: SwapOutcomeFn | undefined,
): ScenarioRun {
  const timeline = runTimeline(spec, config, now, outcome);
  const first = timeline.steps[0];
  if (first === undefined) throw new Error("a timeline always has at least one step");
  return {
    scenario: name,
    title: spec.title,
    now: now.toISOString(),
    lastSwapAt:
      spec.lastSwapMinutesAgo === null
        ? null
        : new Date(now.getTime() - spec.lastSwapMinutesAgo * MS_PER_MINUTE).toISOString(),
    points: timeline.steps.map((step) => ({
      at: step.at,
      fiveHourPercent: step.percents[spec.activeId] ?? 0,
    })),
    activeAccountId: spec.activeId,
    decision: first.decision,
    timeline,
    projection: null,
  };
}

/**
 * Runs a synthetic scenario through `decideUnattended` with fictional accounts: `work-a` (active), `work-b` and
 * `personal`, both with plenty of headroom. The same `config` the job would use decides.
 */
export function runScenario(
  name: ScenarioName,
  config: AutoConfig,
  now: Date,
  outcome?: SwapOutcomeFn,
): ScenarioRun {
  const spec = TIMELINE_SPECS[name];
  if (spec !== undefined) return runTimelineScenario(name, spec, config, now, outcome);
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
