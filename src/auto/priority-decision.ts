// Priority by time (docs/APP-PROTOCOL.md, "Priority"): one account kept in the slot until a deadline, over the
// normal rule. Pure: no disk, no clock of its own. It takes the input the default decision was built from, the
// priority in force and the decision the default reached, and returns what to apply: the default's own decision
// (the priority does not act), a `keep` that holds the account, or a swap into the priority account. The default
// decision is computed first and untouched, so a run without a priority stays identical.
import type { AccountId, UsageSample } from "../core/types.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import { checkFolderPolicy, isPermitted } from "../policy/policy-engine.js";
import { labelOf } from "./messages.js";
import {
  PriorityEndReason,
  PriorityPhase,
  type PriorityPhasePatch,
  type PriorityState,
  type PriorityWaiting,
  PriorityWaitKind,
} from "./priority-store.js";
import { slackExpiresAt, weekHarvestable, weekSlackPercent } from "./smart-swap.js";
import {
  heldByOther,
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
  UnattendedReason,
  type WorstUsage,
  WorstWindow,
  worstUsage,
} from "./unattended-decision.js";

/** A week at or above this is spent for the priority: the account does not come back before the weekly renewal. */
export const WEEK_EXHAUSTED_PERCENT = 99;

/** What the priority did in one evaluation, for the event and the log; null in the outcome = it did not act. */
export type PriorityReason =
  | typeof UnattendedReason.PriorityHold
  | typeof UnattendedReason.PriorityEnter
  | typeof UnattendedReason.PriorityReturn
  | typeof UnattendedReason.PriorityEnded
  | typeof UnattendedReason.PriorityBlockedByFolder;

/** Another account whose week is about to expire with leftover: the status only warns, a priority never leaves for it. */
export interface ExpiringElsewhere {
  readonly accountId: AccountId;
  readonly weekLeftPercent: number;
  readonly resetsAt: string | null;
}

export interface PriorityOutcome {
  /** What to apply: the default's decision unless the priority holds the account or takes the slot. */
  readonly decision: UnattendedDecision;
  /** What the priority did in this evaluation; null when the decision is the default's, unchanged. */
  readonly reason: PriorityReason | null;
  /** Set when the priority ended in this evaluation (the caller removes it and tells the owner). */
  readonly end: PriorityEndReason | null;
  /** The phase fields after this evaluation; null when there is no priority or it ended. */
  readonly phase: PriorityPhasePatch | null;
  readonly expiringElsewhere: ExpiringElsewhere | null;
}

export interface PriorityArgs {
  /** The input the default decision was built from. */
  readonly input: UnattendedInput;
  /** The decision the default rule (or the mode in use) reached from that input. */
  readonly base: UnattendedDecision;
  /** The priority in force; null = none. */
  readonly priority: PriorityState | null;
  /** Swapping is paused by the guard: nothing swaps, the deadline keeps running. */
  readonly guardPaused: boolean;
}

/** Why the priority account cannot take the slot right now (the folder policy), or null. */
function folderObstacle(
  input: Pick<UnattendedInput, "config" | "policy" | "folders" | "foldersUnknown" | "userHome">,
  account: UnattendedInput["views"][number]["account"],
): string | null {
  if (input.foldersUnknown && account.class !== input.config.preferClass) {
    return "the folders of the open sessions could not be seen, so only accounts of the preferred class can enter";
  }
  if (input.folders.length === 0) {
    return isPermitted(input.policy.defaultAllowed, account)
      ? null
      : "the default folder rule does not accept this account";
  }
  for (const folder of input.folders) {
    const verdict = checkFolderPolicy(input.policy, folder, account, input.userHome);
    if (!verdict.allowed) return `policy: ${verdict.reason}`;
  }
  return null;
}

/**
 * The account of another week that is about to expire with leftover (the earliest to renew first), or null. Only
 * accounts that could take the slot count: in the vault, identity intact, measured and not blocked.
 */
export function expiringElsewhere(
  input: Pick<UnattendedInput, "views" | "usage" | "config" | "now">,
  priorityAccountId: AccountId,
): ExpiringElsewhere | null {
  const found: { id: AccountId; left: number; resetsAt: Date | null }[] = [];
  for (const view of input.views) {
    const id = view.account.id;
    if (id === priorityAccountId || view.identityIssue !== null || view.vault === null) continue;
    const sample = input.usage.get(id);
    if (sample === undefined) continue;
    const worst = worstUsage(sample, input.now);
    if (worst === null || worst.window === WorstWindow.Blocked) continue;
    if (!weekHarvestable(sample, input.config, input.now)) continue;
    const left = weekSlackPercent(sample, input.now);
    if (left === null) continue;
    const resetsAt = slackExpiresAt(sample, { percent: left, window: WorstWindow.Week }, input.now);
    found.push({ id, left, resetsAt });
  }
  if (found.length === 0) return null;
  const soonest = found.reduce((best, entry) =>
    (entry.resetsAt?.getTime() ?? Number.POSITIVE_INFINITY) <
    (best.resetsAt?.getTime() ?? Number.POSITIVE_INFINITY)
      ? entry
      : best,
  );
  return {
    accountId: soonest.id,
    weekLeftPercent: Math.round(soonest.left),
    resetsAt: soonest.resetsAt?.toISOString() ?? null,
  };
}

interface FiveHourReading {
  /** The 5 h window is full for the priority: blocked, or at/over its stop percent. */
  readonly full: boolean;
  /** When the window reopens, when known. */
  readonly returnAt: Date | null;
}

function fiveHourOf(sample: UsageSample, stopAtPercent: number, now: Date): FiveHourReading {
  const block = blockState(sample, now);
  if (block.blocked) return { full: true, returnAt: block.until };
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now);
  if (five !== null && five >= stopAtPercent) {
    const resetsAt = sample.fiveHourResetsAt === null ? null : new Date(sample.fiveHourResetsAt);
    return {
      full: true,
      returnAt: resetsAt !== null && resetsAt.getTime() > now.getTime() ? resetsAt : null,
    };
  }
  return { full: false, returnAt: null };
}

function phaseOf(
  priority: PriorityState,
  now: Date,
  next: Omit<PriorityPhasePatch, "phaseSince">,
): PriorityPhasePatch {
  const same = priority.phase === next.phase && priority.waiting?.kind === next.waiting?.kind;
  return { ...next, phaseSince: same ? priority.phaseSince : now.toISOString() };
}

function unchanged(priority: PriorityState): PriorityPhasePatch {
  return {
    phase: priority.phase,
    phaseSince: priority.phaseSince,
    waiting: priority.waiting,
    relayingTo: priority.relayingTo,
    returnAt: priority.returnAt,
  };
}

/**
 * Applies the priority to the default decision. Order of precedence (PDF 4.3): the hard limits (guard pause,
 * folder policy, reservations) stand above the priority; then the priority; the default rule decides everything
 * else. While the account is held, the threshold, the near-reset rule, the ceiling, the projection, the minimum
 * interval, the burn, the harvest and the return to the preferred class do not move it.
 */
export function decideWithPriority(args: PriorityArgs): PriorityOutcome {
  const { input, base, priority } = args;
  if (priority === null) {
    return { decision: base, reason: null, end: null, phase: null, expiringElsewhere: null };
  }
  const { now, views } = input;
  const elsewhere = expiringElsewhere(input, priority.accountId);
  const ended = (end: PriorityEndReason): PriorityOutcome => ({
    decision: base,
    reason: UnattendedReason.PriorityEnded,
    end,
    phase: null,
    expiringElsewhere: elsewhere,
  });
  const passes = (phase: PriorityPhasePatch, reason: PriorityReason | null = null): PriorityOutcome => ({
    decision: base,
    reason,
    end: null,
    phase,
    expiringElsewhere: elsewhere,
  });

  if (Date.parse(priority.until) <= now.getTime()) return ended(PriorityEndReason.Expired);
  const view = views.find((entry) => entry.account.id === priority.accountId);
  if (view === undefined) return ended(PriorityEndReason.AccountRemoved);
  if (view.identityIssue !== null || view.vault === null) return ended(PriorityEndReason.LoginInvalid);

  const accountId = priority.accountId;
  const label = labelOf(views, accountId);
  const active = input.activeAccountId;
  const sample = input.usage.get(accountId);
  const worst = sample === undefined ? null : worstUsage(sample, now);

  if (sample === undefined || worst === null) {
    // Not measured: no way to tell a full window from a calm one. Nothing is decided blindly: the account in the
    // slot stays unless the default itself gives up on an account it cannot measure.
    if (active === accountId && base.reason !== UnattendedReason.ExitUnmeasured) {
      return {
        decision: holdDecision(base, label, worst),
        reason: UnattendedReason.PriorityHold,
        end: null,
        phase: unchanged(priority),
        expiringElsewhere: elsewhere,
      };
    }
    return passes(unchanged(priority));
  }

  const week = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now);
  if (week !== null && week >= WEEK_EXHAUSTED_PERCENT) return ended(PriorityEndReason.WeekExhausted);

  const five = fiveHourOf(sample, priority.stopAtPercent, now);
  if (five.full) {
    // The 5 h window is full: the default rule uses another account (preferring the one whose week expires) and the
    // priority comes back when the window reopens.
    const relayingTo = active !== accountId ? active : base.action === UnattendedAction.Swap ? base.to : null;
    return passes(
      phaseOf(priority, now, {
        phase: PriorityPhase.Relaying,
        waiting: null,
        relayingTo,
        returnAt: five.returnAt?.toISOString() ?? null,
      }),
    );
  }

  if (active === accountId) {
    return {
      decision: holdDecision(base, label, worst),
      reason: UnattendedReason.PriorityHold,
      end: null,
      phase: phaseOf(priority, now, {
        phase: PriorityPhase.Holding,
        waiting: null,
        relayingTo: null,
        returnAt: null,
      }),
      expiringElsewhere: elsewhere,
    };
  }
  if (active === null) return passes(unchanged(priority));

  // The account is available but not in the slot: it takes the slot unless a hard limit says no.
  const waiting = enterObstacle(input, view, label, args.guardPaused);
  if (waiting !== null) {
    const folder = waiting.kind === PriorityWaitKind.Folder;
    return passes(
      phaseOf(priority, now, { phase: PriorityPhase.Waiting, waiting, relayingTo: null, returnAt: null }),
      folder ? UnattendedReason.PriorityBlockedByFolder : null,
    );
  }
  const returning = priority.phase === PriorityPhase.Relaying;
  const reason = returning ? UnattendedReason.PriorityReturn : UnattendedReason.PriorityEnter;
  const text = returning
    ? `The 5 h window of ${label} reopened; the priority takes the slot back.`
    : `Priority of ${label}: taking the slot.`;
  return {
    decision: {
      ...base,
      action: UnattendedAction.Swap,
      reason,
      to: accountId,
      toWorst: worst,
      message: text,
      comebackAt: null,
      comebackAccountId: null,
      situationKey: null,
      waitingAccountIds: [],
      toRunway: null,
      followUpSoon: false,
    },
    reason,
    end: null,
    phase: unchanged(priority),
    expiringElsewhere: elsewhere,
  };
}

function holdDecision(base: UnattendedDecision, label: string, worst: WorstUsage | null): UnattendedDecision {
  return {
    ...base,
    action: UnattendedAction.Keep,
    reason: UnattendedReason.PriorityHold,
    to: null,
    toWorst: null,
    message: `Priority of ${label}: keeping it in the slot${worst === null ? "" : ` (${Math.round(worst.percent)}% used)`}.`,
    comebackAt: null,
    comebackAccountId: null,
    situationKey: null,
    waitingAccountIds: [],
    toRunway: null,
    followUpSoon: false,
  };
}

/**
 * What stops the priority account from entering the slot now (guard pause, folder policy, reservation), or null.
 * Shared with `priority start`, which asks before it swaps.
 */
export function enterObstacle(
  input: Pick<
    UnattendedInput,
    | "config"
    | "views"
    | "activeAccountId"
    | "usage"
    | "policy"
    | "reservations"
    | "now"
    | "userHome"
    | "folders"
    | "foldersUnknown"
  >,
  view: UnattendedInput["views"][number],
  label: string,
  guardPaused: boolean,
): PriorityWaiting | null {
  if (guardPaused) {
    return { kind: PriorityWaitKind.Guard, detail: "swapping is paused by the guard" };
  }
  const folder = folderObstacle(input, view.account);
  if (folder !== null) {
    return {
      kind: PriorityWaitKind.Folder,
      detail: `${label} cannot take the slot: ${folder}`.slice(0, 300),
    };
  }
  if (heldByOther(input.reservations, view, input.views, input.now) !== undefined) {
    return { kind: PriorityWaitKind.Reserved, detail: `${label} is reserved by another holder` };
  }
  const activeView = input.views.find((entry) => entry.account.id === input.activeAccountId);
  if (
    activeView !== undefined &&
    heldByOther(input.reservations, activeView, input.views, input.now) !== undefined
  ) {
    const activeWorst = worstUsage(input.usage.get(activeView.account.id), input.now);
    const blocked = activeWorst?.window === WorstWindow.Blocked;
    if (!blocked && (activeWorst?.percent ?? 0) < input.config.ceilingPercent) {
      return {
        kind: PriorityWaitKind.Reserved,
        detail: `the account in the slot (${labelOf(input.views, activeView.account.id)}) is reserved by another holder`,
      };
    }
  }
  return null;
}
