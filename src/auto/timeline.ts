// Decision timeline over simulated minutes: fictional accounts burning at a constant load, one decision per
// minute, with injectable swap outcomes (committed or not). Pure: no disk, no clock of its own, no randomness.
import type { AccountClass, AccountId, AccountRecord, UsageSample } from "../core/types.js";
import { buildAccountViews } from "../integration/slot-model.js";
import { PROPOSED_POLICY } from "../policy/schema.js";
import { SourceKind, VaultState } from "../swap/constants.js";
import { emptyState, type SwapState } from "../swap/state-store.js";
import type { AutoConfig } from "./auto-config.js";
import type { BurnProfile } from "./capacity.js";
import { checkIntervalAfter } from "./check-interval.js";
import {
  decideUnattended,
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
} from "./unattended-decision.js";
import { CHECK_SLACK_MS } from "./unattended-run.js";

const MS_PER_MINUTE = 60_000;
const FULL_PERCENT = 100;
const HOME = "/home/user";
const MS_PER_SECOND = 1000;
/** The launchd schedule ticks this often (ms); a scheduled timeline decides only on a tick. */
export const TICK_MS = 60_000;

/** A fictional account of a timeline. */
export interface SimAccount {
  readonly id: AccountId;
  readonly class: AccountClass;
  /** Registry plan label ("pro", "team", "max"...); null = unknown. */
  readonly plan: string | null;
  /** Tokens per percentage point of the 5 h window (the window size). The load is in the same unit per minute. */
  readonly size: number;
  /** 5 h window percentage at minute 0. */
  readonly fivePercent: number;
  /** Minutes from minute 0 until the 5 h window resets. */
  readonly fiveResetMinutes: number;
  /** Weekly percentage (constant over the timeline) and minutes to its reset. */
  readonly weekPercent: number;
  readonly weekResetMinutes: number;
  /** Burn profile learned for this account in earlier runs (p90 in its own points per minute); absent = none. */
  readonly profile?: { readonly p90PerMinute: number; readonly observations: number };
}

export interface TimelineSpec {
  readonly title: string;
  readonly accounts: readonly SimAccount[];
  readonly activeId: AccountId;
  /** Load carried by the active account at a minute, in tokens per minute (negative minutes are the seeded history). */
  readonly load: (minute: number) => number;
  /** Minutes of history before minute 0 (one measurement per minute). */
  readonly historyMinutes: number;
  /** Minutes since the last swap at minute 0; null = no swap yet. */
  readonly lastSwapMinutesAgo: number | null;
  /** Decisions are taken at minutes 0..durationMinutes. */
  readonly durationMinutes: number;
  /**
   * true = decisions follow the schedule instead of every minute: after each one the next check is due
   * `checkIntervalAfter` seconds later (a swap attempt: `checkMinSeconds`) and runs on the first launchd tick
   * (`TICK_MS`) that finds it due. Steps then fall at fractional minutes.
   */
  readonly scheduled?: boolean;
  /** Folders of the open sessions (default none). */
  readonly folders?: readonly string[];
  /** Swap outcomes used when the caller injects none (default: every swap commits). */
  readonly defaultOutcome?: SwapOutcomeFn;
  /**
   * Builds the decision function of one run from `now` (default: `decideUnattended`). A scenario with a priority
   * keeps its state in the closure it returns, so every run starts from the same state.
   */
  readonly decider?: (now: Date) => (input: UnattendedInput) => UnattendedDecision;
}

export interface TimelineStep {
  /** Minutes since minute 0; fractional in a scheduled timeline. */
  readonly minute: number;
  readonly at: string;
  /** Account holding the slot when the decision was taken. */
  readonly activeId: AccountId;
  /** 5 h percentage of every account at that minute. */
  readonly percents: Readonly<Record<string, number>>;
  readonly decision: UnattendedDecision;
  /** For a swap decision: did it commit? null = no swap was decided. */
  readonly committed: boolean | null;
  /** Seconds the schedule waits after this decision (scheduled timelines only). */
  readonly nextCheckSeconds?: number;
}

export interface TimelineRun {
  readonly title: string;
  readonly now: string;
  readonly steps: readonly TimelineStep[];
}

/** Decides whether a swap decision commits (default: every swap succeeds). */
export type SwapOutcomeFn = (decision: UnattendedDecision, minute: number) => boolean;

const everySwapCommits: SwapOutcomeFn = () => true;

function recordOf(account: SimAccount): AccountRecord {
  return {
    id: account.id,
    label: account.id,
    configDir: null,
    accountHash: account.id.padEnd(6, "0").slice(0, 6),
    orgName: null,
    orgType: null,
    plan: account.plan,
    emailMasked: null,
    hasExtraUsage: null,
    class: account.class,
    vaulted: false,
  };
}

function stateOf(records: readonly AccountRecord[], activeId: AccountId): SwapState {
  const entry = (record: AccountRecord): SwapState["accounts"][string] => ({
    state: record.id === activeId ? VaultState.Active : VaultState.Parked,
    accountHash: record.accountHash ?? "",
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2000-01-01T00:00:00.000Z",
  });
  return {
    ...emptyState(),
    activeAccountId: activeId,
    accounts: Object.fromEntries(records.map((record) => [record.id, entry(record)])),
  };
}

function sampleOf(account: SimAccount, minute: number, percent: number, now: Date): UsageSample {
  const at = (offsetMinutes: number): string =>
    new Date(now.getTime() + offsetMinutes * MS_PER_MINUTE).toISOString();
  return {
    accountId: account.id,
    measuredAt: at(minute),
    source: "fixture",
    fiveHourPercent: Math.min(FULL_PERCENT, percent),
    fiveHourResetsAt: at(account.fiveResetMinutes),
    weeklyPercent: account.weekPercent,
    weeklyResetsAt: at(account.weekResetMinutes),
    blocked: percent >= FULL_PERCENT,
  };
}

/**
 * Runs the decision once per simulated minute, from minute 0 to `durationMinutes`. The active account's 5 h
 * percentage rises by `load / size` points per minute (capped at 100, which blocks it); the others stay flat. A swap
 * decision moves the load to the destination when `outcome` says it committed; otherwise the active account stays.
 * `now` is minute 0. The history before it is seeded at the same load.
 */
export function runTimeline(
  spec: TimelineSpec,
  config: AutoConfig,
  now: Date,
  outcome?: SwapOutcomeFn,
): TimelineRun {
  const records = spec.accounts.map(recordOf);
  const sizeOf = new Map(spec.accounts.map((account) => [account.id, account.size]));
  const percents = new Map(spec.accounts.map((account) => [account.id, account.fivePercent]));
  const history = new Map<AccountId, UsageSample[]>(spec.accounts.map((account) => [account.id, []]));
  const push = (minute: number): void => {
    for (const account of spec.accounts) {
      history.get(account.id)?.push(sampleOf(account, minute, percents.get(account.id) ?? 0, now));
    }
  };
  // Seed the history backwards from minute 0: the active account was rising at the load of each minute.
  const activeSize = sizeOf.get(spec.activeId) ?? 1;
  let backwards = percents.get(spec.activeId) ?? 0;
  const seeded: { minute: number; percent: number }[] = [];
  for (let back = 1; back <= spec.historyMinutes; back += 1) {
    backwards = Math.max(0, backwards - spec.load(1 - back) / activeSize);
    seeded.push({ minute: -back, percent: backwards });
  }
  for (const entry of seeded.reverse()) {
    for (const account of spec.accounts) {
      const percent = account.id === spec.activeId ? entry.percent : account.fivePercent;
      history.get(account.id)?.push(sampleOf(account, entry.minute, percent, now));
    }
  }

  const burnProfiles = new Map<AccountId, BurnProfile>(
    spec.accounts.flatMap((account) =>
      account.profile === undefined
        ? []
        : [
            [
              account.id,
              {
                peakPerMinute: account.profile.p90PerMinute,
                p90PerMinute: account.profile.p90PerMinute,
                observations: account.profile.observations,
                updatedAt: now.toISOString(),
              },
            ] as const,
          ],
    ),
  );
  const decide = spec.decider?.(now) ?? decideUnattended;
  let activeId = spec.activeId;
  let lastSwapAt: Date | null =
    spec.lastSwapMinutesAgo === null
      ? null
      : new Date(now.getTime() - spec.lastSwapMinutesAgo * MS_PER_MINUTE);
  const steps: TimelineStep[] = [];
  const reset = new Set<AccountId>();
  let elapsedMs = 0;
  let previousMs = 0;
  while (elapsedMs / MS_PER_MINUTE <= spec.durationMinutes) {
    const minute = elapsedMs / MS_PER_MINUTE;
    if (elapsedMs > 0) {
      const size = sizeOf.get(activeId) ?? 1;
      const grown =
        (percents.get(activeId) ?? 0) +
        (spec.load(minute) / size) * ((elapsedMs - previousMs) / MS_PER_MINUTE);
      percents.set(activeId, Math.min(FULL_PERCENT, grown));
    }
    // A 5 h window whose reset has passed starts over from zero.
    for (const account of spec.accounts) {
      if (!reset.has(account.id) && account.fiveResetMinutes <= minute) {
        reset.add(account.id);
        percents.set(account.id, 0);
      }
    }
    push(minute);
    const at = new Date(now.getTime() + elapsedMs);
    const usage = new Map<AccountId, UsageSample>(
      spec.accounts.flatMap((account) => {
        const latest = history.get(account.id)?.at(-1);
        return latest === undefined ? [] : [[account.id, latest] as const];
      }),
    );
    const decision = decide({
      config,
      views: buildAccountViews(records, stateOf(records, activeId)),
      activeAccountId: activeId,
      usage,
      policy: PROPOSED_POLICY,
      reservations: [],
      now: at,
      userHome: HOME,
      folders: spec.folders ?? [],
      foldersUnknown: false,
      timeZone: "UTC",
      lastSwapAt,
      history,
      burnProfiles,
    });
    const committed =
      decision.action === UnattendedAction.Swap && decision.to !== null
        ? (outcome ?? spec.defaultOutcome ?? everySwapCommits)(decision, minute)
        : null;
    const nextCheckSeconds =
      committed !== null ? config.checkMinSeconds : checkIntervalAfter(decision, config, at).seconds;
    steps.push({
      minute,
      at: at.toISOString(),
      activeId,
      percents: Object.fromEntries(percents),
      decision,
      committed,
      ...(spec.scheduled === true ? { nextCheckSeconds } : {}),
    });
    if (committed === true && decision.to !== null) {
      activeId = decision.to;
      lastSwapAt = at;
    }
    previousMs = elapsedMs;
    elapsedMs = spec.scheduled === true ? nextTickMs(elapsedMs, nextCheckSeconds) : elapsedMs + MS_PER_MINUTE;
  }
  return { title: spec.title, now: now.toISOString(), steps };
}

/** First launchd tick that finds the check due: the tick at or after `due - CHECK_SLACK_MS`. */
function nextTickMs(elapsedMs: number, seconds: number): number {
  const due = elapsedMs + seconds * MS_PER_SECOND - CHECK_SLACK_MS;
  return Math.max(elapsedMs + TICK_MS, Math.ceil(due / TICK_MS) * TICK_MS);
}
