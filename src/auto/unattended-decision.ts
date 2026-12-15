import type { AccountClass, AccountId, Reservation, UsageSample } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { blockState, bothWindowsMeasured, effectivePercent, hasUsageData } from "../meter/usage-math.js";
import { checkFolderPolicy, isPermitted } from "../policy/policy-engine.js";
import type { Policy } from "../policy/schema.js";
import { VaultState } from "../swap/constants.js";
import type { AutoConfig } from "./auto-config.js";
import {
  type AccountCapacity,
  activeLoadOf,
  type BurnProfile,
  capacityRatio,
  describeRunway,
  describeRunwayMinutes,
  estimateRunway,
  freshProfile,
  LoadSource,
  lastsLongEnough,
  learnBurnProfile,
  loadForCandidate,
  orderByRunway,
  type RunwayEstimate,
} from "./capacity.js";
import { effectiveSlack, learnWeekPerFiveHourPoint } from "./effective-slack.js";
import {
  compareDestinations,
  describeBurn,
  describeDestination,
  describeDuration,
  describeHarvest,
  describeLeave,
  describeProjection,
  describeStay,
  destinationOf,
  exhaustionImminent,
  expiresNotAfter,
  imminentLeadMinutes,
  percentLabel,
  pickDestination,
  planExit,
  projectsOverflow,
  type SmartSwapParams,
  slackExpiresAt,
  weekExpiring,
  weekHarvestable,
  weekSlackPercent,
} from "./smart-swap.js";
import { type WeekExpiryFlag, weekExpiryActive } from "./week-expiry.js";

const FULL_PERCENT = 100;
/** An earlier measurement stands in for a candidate that failed to measure only while it is this recent (ms): usage keeps rising. */
const MAX_CANDIDATE_STALE_MS = 30 * 60_000;
const MS_PER_MINUTE = 60_000;
/** Default lead (minutes to 100%) inside which an account about to run out skips the minimum interval. */
const DEFAULT_IMMINENT_MINUTES = 10;

export const UnattendedAction = { Keep: "keep", Swap: "swap", Wait: "wait" } as const;
export type UnattendedAction = (typeof UnattendedAction)[keyof typeof UnattendedAction];

export const UnattendedReason = {
  NoActiveAccount: "no-active-account",
  ActiveNotMeasured: "active-not-measured",
  /** The active account could not be measured for several runs in a row; another one has real headroom in both windows. */
  ExitUnmeasured: "exit-unmeasured",
  ActiveWithinLimit: "active-within-limit",
  /** The owner swapped by hand a moment ago (`respectManualMinutes`): a move that could wait is held. */
  ManualSwapRespected: "manual-swap-respected",
  ActiveReserved: "active-reserved",
  MinInterval: "min-interval",
  /** The active account's worst window reached the threshold. */
  ExitThreshold: "exit-threshold",
  /** The active account is blocked by a usage limit. */
  ExitBlocked: "exit-blocked",
  /** A window of the active account is at or above the absolute ceiling (and the threshold alone would not have left yet). */
  ExitCeiling: "exit-ceiling",
  /** The active account is not of the preferred class and the preferred one already has plenty of headroom. */
  ReturnPreferred: "return-preferred",
  NoCandidate: "no-candidate",
  /** Above the threshold, and no other responsive account is lighter: stay on it until the limit. */
  NoLighterAccount: "no-lighter",
  /** Above the threshold, but the window holding the active account resets soon: stay on it until close to the limit. */
  StayNearReset: "stay-near-reset",
  /**
   * The week of the active account is about to reset with leftover in it (`burnExpiring`): it is spent to the end and
   * leaves only when blocked.
   */
  BurnExpiring: "burn-expiring",
  /** At the pace of the latest measurements the active account overflows before the next run: leave early. */
  ExitProjected: "exit-projected",
  /** Every account is spent: it moves to the one that returns first, so the way back is immediate. */
  ExitAllSpent: "all-spent",
  /** Another account has leftover in a week that resets soon: go spend its leftover first. */
  HarvestExpiring: "harvest-expiring",
  /** The harvest is over (the harvested account's week reset): go back to the account it came from. */
  HarvestReturn: "harvest-return",
  /** Balance mode: the active account is clearly more loaded than another one, so the slot moves to the lightest. */
  BalanceSpread: "balance-spread",
  /** A priority keeps its account in the slot over the rule (see priority-decision.ts). */
  PriorityHold: "priority-hold",
  /** A priority takes the slot (it was waiting for a folder, a reservation or the guard). */
  PriorityEnter: "priority-enter",
  /** The 5 h window of the priority account reopened: the slot goes back to it. */
  PriorityReturn: "priority-return",
  /** The priority ended in this evaluation and the rule decides from the slot. */
  PriorityEnded: "priority-ended",
  /** The priority waits: the folder policy does not accept its account for an open folder. */
  PriorityBlockedByFolder: "priority-blocked-by-folder",
} as const;
export type UnattendedReason = (typeof UnattendedReason)[keyof typeof UnattendedReason];

export const WorstWindow = { Blocked: "blocked", FiveHour: "five-hour", Week: "week" } as const;
export type WorstWindow = (typeof WorstWindow)[keyof typeof WorstWindow];

export interface WorstUsage {
  readonly percent: number;
  readonly window: WorstWindow;
}

/** Worst window of an account: the larger of 5 h and week; blocked counts as 100. null = not measured. */
export function worstUsage(sample: UsageSample | undefined, now: Date): WorstUsage | null {
  if (sample === undefined) return null;
  if (blockState(sample, now).blocked) return { percent: FULL_PERCENT, window: WorstWindow.Blocked };
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now);
  const week = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now);
  if (five === null && week === null) return null;
  return (week ?? -1) >= (five ?? -1)
    ? { percent: week ?? 0, window: WorstWindow.Week }
    : { percent: five ?? 0, window: WorstWindow.FiveHour };
}

/** Harvest in progress (kept in auto-state.json by the job). */
export interface HarvestState {
  /** Account whose weekly leftover is being spent. */
  readonly harvestedAccountId: AccountId;
  /** Account the harvest left from; where it returns when the harvested week resets. */
  readonly returnToAccountId: AccountId;
  /** Reset of the harvested week (ISO). */
  readonly weekResetsAt: string;
}

/** When the active account should leave, and why (to explain the decision). */
export interface ExitPlan {
  /** Window holding the active account (the one that must reset for it to drop back below the threshold). */
  readonly limitingWindow: WorstWindow;
  readonly resetAt: Date | null;
  /** The holding window's reset is near: stay until `exitAtPercent`. */
  readonly nearReset: boolean;
  /** Percentage at which it leaves: the threshold (reset far) or the ceiling with a reset near. */
  readonly exitAtPercent: number;
  /** Projected percentage at the horizon, by the pace of the latest measurements; null = no history. */
  readonly projectedPercent: number | null;
  /** The projection reaches 100% minus the safety margin inside the horizon (or 100% when the reset comes first). */
  readonly projectionExceeds: boolean;
  /** Pessimistic usage rate (pp/min) of the fastest window; null = no history. */
  readonly ratePerMinute: number | null;
  /** Minutes until 100% at that rate; null = not rising or no history. */
  readonly minutesToLimit: number | null;
  /** Absolute ceiling (in %): any window at or above it leaves at once, outside a near reset. */
  readonly ceilingPercent: number;
  /** Minutes until the next reading of the active account is in hand (the wait the pace asks for plus one measurement). Absent = not computed. */
  readonly lookaheadMinutes?: number;
  /** At the pessimistic rate a window still below the exit reaches it within `lookaheadMinutes`: leave now. Absent = false. */
  readonly reachesExitBeforeNextCheck?: boolean;
}

export const DestinationTier = {
  /** Leftover of a week that resets soon (harvest). */
  Harvest: "harvest",
  BelowThreshold: "below-threshold",
  AboveThreshold: "above-threshold",
} as const;
export type DestinationTier = (typeof DestinationTier)[keyof typeof DestinationTier];

/** Destination candidate, in order of preference, with the reason. */
export interface DestinationView {
  readonly accountId: AccountId;
  readonly class: AccountClass;
  readonly worst: WorstUsage;
  /** Effective headroom in the percentage of the window that binds it (100 minus the worst window when not computed). */
  readonly slackPercent: number;
  /** Effective headroom in 5 h points (see effective-slack.ts): the ranking unit; absent = use `slackPercent`. */
  readonly effectivePoints?: number;
  /** When the headroom expires (reset of the window limiting it); null = unknown. */
  readonly slackExpiresAt: Date | null;
  readonly tier: DestinationTier;
  /** How long it lasts under the load the active account carries now; absent or null = no load known. */
  readonly runway?: RunwayEstimate | null;
}

export interface UnattendedInput {
  readonly config: AutoConfig & WeekExpiryFlag;
  readonly views: readonly AccountView[];
  readonly activeAccountId: AccountId | null;
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly userHome: string;
  /** Folders of the open `claude` sessions. Empty = only the policy's default rule applies. */
  readonly folders: readonly string[];
  /** The sessions could not be discovered: only accounts of the preferred class are candidates. */
  readonly foldersUnknown: boolean;
  /** Last swap (automatic or not); holds back consecutive swaps. */
  readonly lastSwapAt: Date | null;
  readonly timeZone?: string;
  /** Earlier measurements per account (oldest first), for the usage pace. Absent = no projection. */
  readonly history?: ReadonlyMap<AccountId, readonly UsageSample[]>;
  /** Harvest in progress; absent or null = none. */
  readonly harvest?: HarvestState | null;
  /** Claude Code just reported a limit (the limit hook): any exit skips the minimum interval between swaps. */
  readonly limitHit?: boolean;
  /** Burn profiles kept across runs (`UsageHistoryStore.loadProfiles`); absent = learned from `history` alone. */
  readonly burnProfiles?: ReadonlyMap<AccountId, BurnProfile>;
  /** Consecutive runs in which the active account could not be measured (`auto-state.json`); absent = 0. */
  readonly unmeasuredRounds?: number;
  /**
   * The last swap was made by the owner, by hand, and `respectManualMinutes` is on: a move that could wait is held for
   * that long after it. Absent or null = the rule is off or there is no manual swap to respect.
   */
  readonly manualSwap?: ManualSwapRespect | null;
  /** Accounts the owner keeps out of automatic swaps (`auto-modes.json`): never a destination; the active one is not forced out. */
  readonly excludedAccounts?: readonly AccountId[];
}

export interface ManualSwapRespect {
  /** When the manual swap finished. */
  readonly at: Date;
  /** `respectManualMinutes` (greater than 0). */
  readonly minutes: number;
}

/**
 * Is this decision a `keep` that the rule chose on purpose, as opposed to a tool that failed to move the account?
 * Deliberate: the window holding the account resets soon (so it stays up to the near-reset ceiling, which is also
 * where a harvest ends up), the account is reserved by someone else, the minimum interval since the last swap holds,
 * or the other accounts are lighter by less than the minimum gain (the owner is told once by its own notice).
 * Not deliberate, so the stuck alarm stays on: nothing could be measured, no destination exists, or the active
 * account is stuck above a limit it was meant to leave.
 */
export function isDeliberateKeep(decision: UnattendedDecision): boolean {
  if (decision.action !== UnattendedAction.Keep) return false;
  switch (decision.reason) {
    case UnattendedReason.StayNearReset:
    case UnattendedReason.BurnExpiring:
    case UnattendedReason.ActiveReserved:
    case UnattendedReason.MinInterval:
    case UnattendedReason.ManualSwapRespected:
    case UnattendedReason.PriorityHold:
      return true;
    case UnattendedReason.NoLighterAccount:
      // `situationKey` is only set when lighter accounts exist and the minimum gain ruled them out.
      return decision.situationKey !== null;
    default:
      return false;
  }
}

/** Why an account was not chosen: a code (`blocked-until <ISO>` carries its instant) that stays stable across versions. */
export const RejectionCode = {
  NotInVault: "not-in-vault",
  /** The owner turned automatic swapping off for this account (`account set-auto-swap <id> off`). */
  ExcludedByOwner: "excluded-by-owner",
  /** The account's folder is logged in as another real account than the registered one (changed or duplicate). */
  IdentityMismatch: "identity-mismatch",
  SameRealAccount: "same-real-account",
  FoldersUnknown: "folders-unknown",
  FolderPolicy: "folder-policy",
  Reserved: "reserved",
  NotMeasured: "not-measured",
  /** Followed by the instant it returns: `blocked-until 2026-12-09T22:10:00.000Z`; bare when unknown. */
  Blocked: "blocked",
  VaultObsolete: "vault-obsolete",
  BelowMinSlack: "below-min-slack",
  FiveHourAboveThreshold: "five-hour-window-above-threshold",
  WeekAboveThreshold: "week-window-above-threshold",
  ProjectedShortRunway: "projected-short-runway",
  LowerRanked: "lower-ranked",
} as const;

export interface Rejection {
  readonly accountId: AccountId;
  readonly reason: string;
}

export interface Candidate {
  readonly accountId: AccountId;
  readonly worst: WorstUsage;
  readonly class: AccountClass;
}

export interface UnattendedDecision {
  readonly action: UnattendedAction;
  readonly reason: UnattendedReason;
  readonly from: AccountId | null;
  readonly to: AccountId | null;
  readonly fromWorst: WorstUsage | null;
  readonly toWorst: WorstUsage | null;
  /** Sentence in English for the log. */
  readonly message: string;
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
  /**
   * Every account that was not chosen, with a short stable code (see `RejectionCode`): the structured twin of
   * `excluded`, which keeps the sentence. In `wait` and `no-lighter` the message names them too.
   */
  readonly rejected: readonly Rejection[];
  /** In `wait`: when the first account drops back below the threshold; null = unknown. */
  readonly comebackAt: Date | null;
  readonly comebackAccountId: AccountId | null;
  /** In `wait`: identifies the situation (accounts involved + comeback time) so it is notified only once. */
  readonly situationKey: string | null;
  /** Accounts in a waiting situation (for the notification). */
  readonly waitingAccountIds: readonly AccountId[];
  /** Exit plan of the active account; null when there is no measured active account. */
  readonly plan: ExitPlan | null;
  /** Destination candidates in order of preference (empty when not evaluated). */
  readonly ranking: readonly DestinationView[];
  /** Runway of the chosen destination under the current load; absent or null = not estimated. */
  readonly toRunway?: RunwayEstimate | null;
  /** The chosen destination will not last the minimum runway: check again soon. */
  readonly followUpSoon?: boolean;
}

/**
 * Auto-swap decision with nobody present (see docs/SMART-SWAP.md). Pure (no disk, no clock of its own). It
 * leaves the active account when it is blocked, when the worst window reaches the plan's exit percentage
 * (threshold with a far reset, ceiling with a near reset) or when the projection overflows the account. Where to
 * go: ordered by tier (harvest, below, above the threshold) and by the headroom that expires first. Without
 * needing to leave, it harvests the leftover of another account's week that resets soon, returns from the harvest
 * and returns to the preferred class. It only waits when the active account is blocked and no other one will do.
 * It respects the minimum interval and the active account's reservation (blocked ignores both).
 */
export function decideUnattended(input: UnattendedInput): UnattendedDecision {
  const decision = holdForManualSwap(input, decideCore(input));
  if (decision.to === null) return decision;
  // The destination is chosen: the eligible accounts that ranked below it were passed over, not ruled out.
  const known = new Set(decision.rejected.map((entry) => entry.accountId));
  const passedOver = decision.ranking
    .filter((entry) => entry.accountId !== decision.to && !known.has(entry.accountId))
    .map((entry) => ({ accountId: entry.accountId, reason: RejectionCode.LowerRanked }));
  return passedOver.length === 0
    ? decision
    : { ...decision, rejected: [...decision.rejected, ...passedOver] };
}

/** Moves that can wait: the owner's manual swap is not undone by them. The urgent exits are not in this list. */
const HOLDABLE_REASONS: ReadonlySet<string> = new Set([
  UnattendedReason.ExitThreshold,
  UnattendedReason.ExitProjected,
  UnattendedReason.ReturnPreferred,
  UnattendedReason.HarvestExpiring,
  UnattendedReason.HarvestReturn,
  UnattendedReason.BalanceSpread,
]);

/**
 * `respectManualMinutes`: within that many minutes after a swap the owner made by hand, every move that is not urgent
 * is held (`manual-swap-respected`): the exit by threshold or by an early projection, the return to the preferred
 * class, the harvest and its return, the balance move. A blocked account, the absolute ceiling, a projection that
 * overflows or is about to run out, and a limit just reported stay urgent and are never held.
 */
export function holdForManualSwap(input: UnattendedInput, decision: UnattendedDecision): UnattendedDecision {
  const respect = input.manualSwap;
  if (respect === null || respect === undefined || respect.minutes <= 0) return decision;
  if (decision.action !== UnattendedAction.Swap || !HOLDABLE_REASONS.has(decision.reason)) return decision;
  const since = Math.max(0, input.now.getTime() - respect.at.getTime());
  const left = respect.minutes * MS_PER_MINUTE - since;
  if (left <= 0 || isUrgentMove(input, decision)) return decision;
  const minutesLeft = Math.ceil(left / MS_PER_MINUTE);
  return {
    ...decision,
    action: UnattendedAction.Keep,
    reason: UnattendedReason.ManualSwapRespected,
    to: null,
    toWorst: null,
    toRunway: null,
    followUpSoon: false,
    message: `You swapped by hand ${describeDuration(since)} ago; keeping the account for ${minutesLeft} more min. Held: ${decision.message}`,
  };
}

/** A move off the active account that cannot wait for the manual swap to age: the limit is hit or about to be. */
function isUrgentMove(input: UnattendedInput, decision: UnattendedDecision): boolean {
  const plan = decision.plan;
  if (input.limitHit === true) return true;
  if (plan === null) return false;
  if ((decision.fromWorst?.percent ?? 0) >= plan.ceilingPercent) return true;
  if (plan.reachesExitBeforeNextCheck === true) return true;
  if (plan.projectionExceeds && plan.projectedPercent !== null && plan.projectedPercent >= FULL_PERCENT)
    return true;
  return exhaustionImminent(plan, imminentLeadMinutes(input.config));
}

function decideCore(input: UnattendedInput): UnattendedDecision {
  const { config, now } = input;
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const activeView = input.views.find((view) => view.account.id === input.activeAccountId);
  const blank = {
    from: input.activeAccountId,
    to: null,
    fromWorst: null,
    toWorst: null,
    excluded: [],
    rejected: [],
    comebackAt: null,
    comebackAccountId: null,
    situationKey: null,
    waitingAccountIds: [],
    plan: null,
    ranking: [],
  };
  if (input.activeAccountId === null || activeView === undefined) {
    return {
      ...blank,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.NoActiveAccount,
      message: "The vault has no active account in the slot; not swapping.",
    };
  }
  const activeId = input.activeAccountId;
  const evidence = activeEvidence(input, activeId);
  const activeSample = evidence?.sample;
  const activeWorst = evidence?.worst ?? null;
  if (activeWorst === null || activeSample === undefined) {
    const blind = unmeasuredExit(input, activeView, blank);
    if (blind !== null) return blind;
    return {
      ...blank,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.ActiveNotMeasured,
      message: `The active account's (${activeId}) usage was not measured; not swapping blindly.`,
    };
  }
  const blocked = activeWorst.window === WorstWindow.Blocked;
  const threshold = config.thresholdPercent;
  // Burning: the account's week is about to reset with leftover, so it is spent to the end. Only on a fresh
  // measurement: an earlier reading standing in for a failed one keeps the plainer rule.
  const burning =
    weekExpiryActive(config) &&
    config.burnExpiring &&
    !blocked &&
    evidence?.staleNote === "" &&
    weekExpiring(activeSample, config, now);
  const plan = planExit(activeSample, activeWorst, config, now, input.history?.get(activeId) ?? [], burning);
  const emergency = isEmergency(input, activeWorst, plan);
  const assessment = assessCandidates(input, activeView, activeSample, activeWorst, emergency);
  const base = {
    ...blank,
    fromWorst: activeWorst,
    plan,
    ranking: assessment.ranking,
    excluded: assessment.excluded,
    rejected: assessment.rejected,
  };
  const percent = percentLabel(activeWorst.percent);
  const heldBy = heldByOther(input.reservations, activeView, input.views, now);
  const intervalHolds =
    !blocked &&
    input.lastSwapAt !== null &&
    now.getTime() - input.lastSwapAt.getTime() < config.minMinutesBetweenSwaps * MS_PER_MINUTE;
  const intervalMessage = `Less than ${config.minMinutesBetweenSwaps} min since the last swap; waiting.`;

  const lead = imminentLeadMinutes(config);
  const verdict = burning ? null : exitVerdict(plan, activeWorst, blocked, input.limitHit === true, lead);
  if (verdict !== null) {
    const reason = verdict.reason;
    const why = `${explainExit(reason, { activeId, percent, plan, params: config, now, zone })}${evidence?.staleNote ?? ""}`;
    // A reservation holds the account back from a preventive exit, not from the absolute ceiling: its holder would
    // be stranded at the limit anyway while another account has room.
    if (heldBy !== undefined && !blocked && activeWorst.percent < plan.ceilingPercent) {
      return {
        ...base,
        action: UnattendedAction.Keep,
        reason: UnattendedReason.ActiveReserved,
        message: `${why}, but it is reserved by ${heldBy.holder}; keeping it.`,
      };
    }
    if (intervalHolds && !verdict.urgent) {
      return {
        ...base,
        action: UnattendedAction.Keep,
        reason: UnattendedReason.MinInterval,
        message: `${why}. ${intervalMessage}`,
      };
    }
    const best = pickDestination(assessment.ranking, activeWorst, gainFor(config, emergency));
    if (best === undefined) {
      const spent = allSpentDecision(
        input,
        activeView,
        activeWorst,
        assessment,
        base,
        blocked,
        intervalHolds,
        zone,
      );
      if (spent !== null) return spent;
      if (!blocked) {
        // Candidates that are lighter but by less than the minimum gain: said once per situation (see `noGainKey`).
        const noGain = assessment.ranking
          .filter((candidate) => candidate.worst.percent < activeWorst.percent)
          .map((candidate) => candidate.accountId);
        return {
          ...base,
          ...(noGain.length === 0
            ? {}
            : {
                situationKey: `no-gain:${activeId}|${[...noGain].sort().join(",")}`,
                waitingAccountIds: noGain,
              }),
          action: UnattendedAction.Keep,
          reason: UnattendedReason.NoLighterAccount,
          message: `${why}, but no other responsive account is lighter; staying on it until the limit.${notChosenText(assessment.rejected, zone)}`,
        };
      }
      const comeback = comebackOf(input, activeView, activeWorst, threshold, assessment.limited);
      const when =
        comeback.at === null
          ? "no known comeback time"
          : `the first one returns at ${formatInstant(comeback.at, zone)}`;
      return {
        ...base,
        action: UnattendedAction.Wait,
        reason: UnattendedReason.NoCandidate,
        comebackAt: comeback.at,
        comebackAccountId: comeback.accountId,
        waitingAccountIds: comeback.waiting,
        situationKey: `${[...comeback.waiting].sort().join(",")}|${comeback.at?.toISOString() ?? "?"}`,
        message: `${why}, but no other account has permitted headroom for the open folders; ${when}.${notChosenText(assessment.rejected, zone)}`,
      };
    }
    return {
      ...base,
      action: UnattendedAction.Swap,
      reason,
      to: best.accountId,
      toWorst: best.worst,
      toRunway: best.runway ?? null,
      followUpSoon: assessment.capacity.noneLasts && best.runway?.minutes != null,
      message: `${why}. ${describeDestination(best, now, zone)}.${capacityText(best, assessment.capacity, config.minRunwayMinutes)}`,
    };
  }

  if (activeWorst.percent >= threshold) {
    if (burning) {
      return {
        ...base,
        action: UnattendedAction.Keep,
        reason: UnattendedReason.BurnExpiring,
        message: `The active account (${activeId}) is at ${percent}% (threshold ${threshold}%); ${describeBurn(activeSample, now, zone)}.`,
      };
    }
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.StayNearReset,
      message: `The active account (${activeId}) is at ${percent}% (threshold ${threshold}%); ${describeStay(plan, now, zone)}.`,
    };
  }

  const comeback = harvestReturnDecision(input, base, activeId, intervalHolds, heldBy !== undefined);
  if (comeback !== null) return comeback;

  const harvest = harvestDecision(input, base, activeSample, activeId, intervalHolds, heldBy !== undefined);
  if (harvest !== null) return harvest;

  if (activeView.account.class !== config.preferClass && !burning) {
    const ceiling = threshold - config.returnMarginPercent;
    const activeExpiry = slackExpiresAt(activeSample, activeWorst, now);
    const back = assessment.ranking.find(
      (candidate) =>
        candidate.class === config.preferClass &&
        candidate.worst.percent <= ceiling &&
        expiresNotAfter(candidate.slackExpiresAt, activeExpiry) &&
        lastsLongEnough(candidate.runway, config.minRunwayMinutes),
    );
    if (back !== undefined) {
      // An active account about to run out is not held back by the minimum interval: it would be stranded.
      if (intervalHolds && !exhaustionImminent(plan, lead)) {
        return {
          ...base,
          action: UnattendedAction.Keep,
          reason: UnattendedReason.MinInterval,
          message: `Can go back to ${back.accountId}. ${intervalMessage}`,
        };
      }
      return {
        ...base,
        action: UnattendedAction.Swap,
        reason: UnattendedReason.ReturnPreferred,
        to: back.accountId,
        toWorst: back.worst,
        toRunway: back.runway ?? null,
        message: `Account ${back.accountId} (preferred class) is at ${Math.round(back.worst.percent)}%, with headroom that does not expire after the active account's; going back to it.${capacityText(back, assessment.capacity, config.minRunwayMinutes)}`,
      };
    }
  }
  return {
    ...base,
    action: UnattendedAction.Keep,
    reason: UnattendedReason.ActiveWithinLimit,
    message: `The active account (${activeId}) is at ${percent}%, below the ${threshold}% threshold; ${describeStay(plan, now, zone)}; keeping it.`,
  };
}

type ExitReason =
  | typeof UnattendedReason.ExitBlocked
  | typeof UnattendedReason.ExitCeiling
  | typeof UnattendedReason.ExitThreshold
  | typeof UnattendedReason.ExitProjected;

export interface ExitVerdict {
  readonly reason: ExitReason;
  /** The exit skips the minimum interval between swaps: the limit is already hit, or about to be. */
  readonly urgent: boolean;
}

/**
 * Why the active account must leave; null = it stays. Order: blocked; the exit percentage (threshold, or the
 * ceiling of a near reset); the absolute ceiling (outside a near reset); the projection. It is urgent (it skips
 * the minimum interval between swaps) when the account is blocked, at or above the exit percentage (the threshold,
 * or the ceiling of a near reset) or the absolute ceiling, projected to reach 100% inside the horizon or within
 * `imminentMinutes`, or when Claude Code has just reported a limit.
 */
export function exitVerdict(
  plan: ExitPlan,
  worst: WorstUsage,
  blocked: boolean,
  limitHit = false,
  imminentMinutes = DEFAULT_IMMINENT_MINUTES,
): ExitVerdict | null {
  const atCeiling = worst.percent >= plan.ceilingPercent;
  const overflowing = plan.projectedPercent !== null && plan.projectedPercent >= FULL_PERCENT;
  const urgent =
    blocked ||
    atCeiling ||
    worst.percent >= plan.exitAtPercent ||
    (plan.projectionExceeds && overflowing) ||
    plan.reachesExitBeforeNextCheck === true ||
    exhaustionImminent(plan, imminentMinutes) ||
    limitHit;
  if (blocked) return { reason: UnattendedReason.ExitBlocked, urgent };
  if (worst.percent >= plan.exitAtPercent) return { reason: UnattendedReason.ExitThreshold, urgent };
  if (atCeiling && !plan.nearReset) return { reason: UnattendedReason.ExitCeiling, urgent };
  if (plan.reachesExitBeforeNextCheck === true) return { reason: UnattendedReason.ExitProjected, urgent };
  if (projectsOverflow(plan)) return { reason: UnattendedReason.ExitProjected, urgent };
  return null;
}

interface ActiveEvidence {
  readonly sample: UsageSample;
  readonly worst: WorstUsage;
  /** Text appended to the explanation when the evidence is an earlier measurement. */
  readonly staleNote: string;
}

/**
 * What the decision knows about the active account. The current measurement; when the account could not be
 * measured (a limited account often does not answer `/usage`), the latest earlier measurement, but only if it
 * already showed the account at or above the ceiling: usage never drops before a reset, and a reset that has
 * passed already counts as zero. Without either, null.
 */
function activeEvidence(input: UnattendedInput, activeId: AccountId): ActiveEvidence | null {
  const { now } = input;
  const current = input.usage.get(activeId);
  const worst = worstUsage(current, now);
  if (current !== undefined && worst !== null) return { sample: current, worst, staleNote: "" };
  const earlier = (input.history?.get(activeId) ?? [])
    .filter((sample) => hasUsageData(sample) && Date.parse(sample.measuredAt) <= now.getTime())
    .at(-1);
  const earlierWorst = worstUsage(earlier, now);
  if (earlier === undefined || earlierWorst === null || earlierWorst.percent < input.config.ceilingPercent) {
    return null;
  }
  const age = describeDuration(now.getTime() - Date.parse(earlier.measuredAt));
  return {
    sample: earlier,
    worst: earlierWorst,
    staleNote: ` (it could not be measured now; the last measurement, ${age} ago, had it at the ceiling)`,
  };
}

/**
 * The measurement of the active account has failed for `unmeasuredSwapRounds` runs in a row: staying put would strand
 * the owner at a limit nobody can see. Leaves only for an account that was measured in both windows and is below
 * the threshold (never for one with a week unknown or a blocked one), so the protection against swapping blindly
 * still holds for every other case.
 */
function unmeasuredExit(
  input: UnattendedInput,
  activeView: AccountView,
  blank: Omit<UnattendedDecision, "action" | "reason" | "message">,
): UnattendedDecision | null {
  const { config, now } = input;
  if ((input.unmeasuredRounds ?? 0) < config.unmeasuredSwapRounds) return null;
  const threshold = config.thresholdPercent;
  // Stand-in for the unknown active account: at the threshold, so a candidate has to be clearly better.
  const stand: UsageSample = {
    accountId: activeView.account.id,
    measuredAt: now.toISOString(),
    source: "fixture",
    fiveHourPercent: threshold,
    fiveHourResetsAt: null,
    weeklyPercent: 0,
    weeklyResetsAt: null,
    blocked: false,
  };
  const worst: WorstUsage = { percent: threshold, window: WorstWindow.FiveHour };
  const assessment = assessCandidates(input, activeView, stand, worst, false);
  const best = assessment.ranking.find((candidate) => candidate.worst.percent < threshold);
  if (best === undefined) {
    // Nobody to move to: stay, but keep what the alarm needs to say who was ruled out, why, and when one returns.
    const returns = assessment.limited.flatMap((entry) => {
      const at = returnTime(entry.sample, now, threshold);
      return at === null ? [] : [{ at, accountId: entry.accountId }];
    });
    const first = returns.sort((a, b) => a.at.getTime() - b.at.getTime())[0];
    return {
      ...blank,
      ranking: assessment.ranking,
      excluded: assessment.excluded,
      rejected: assessment.rejected,
      comebackAt: first?.at ?? null,
      comebackAccountId: first?.accountId ?? null,
      waitingAccountIds: assessment.limited.map((entry) => entry.accountId),
      action: UnattendedAction.Keep,
      reason: UnattendedReason.ActiveNotMeasured,
      message: `The active account's (${activeView.account.id}) usage could not be measured in ${input.unmeasuredRounds} runs in a row, and no other account is measured with real headroom to move to; staying on it.${notChosenText(assessment.rejected, input.timeZone ?? DEFAULT_TIME_ZONE)}`,
    };
  }
  return {
    ...blank,
    ranking: assessment.ranking,
    excluded: assessment.excluded,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.ExitUnmeasured,
    to: best.accountId,
    toWorst: best.worst,
    message: `The active account's (${activeView.account.id}) usage could not be measured in ${input.unmeasuredRounds} runs in a row; ${best.accountId} is measured at ${Math.round(best.worst.percent)}% in its tightest window, so moving there instead of waiting for a limit nobody can see.`,
  };
}

interface ExitContext {
  readonly activeId: AccountId;
  readonly percent: string;
  readonly plan: ExitPlan;
  readonly params: SmartSwapParams;
  readonly now: Date;
  readonly zone: string;
}

/** First half of an exit sentence: what happened to the active account and the reset or projection rule. */
function explainExit(reason: ExitReason, context: ExitContext): string {
  const { activeId, percent, plan, params, now, zone } = context;
  if (reason === UnattendedReason.ExitBlocked) return `The active account (${activeId}) is blocked`;
  if (reason === UnattendedReason.ExitCeiling) {
    return `The active account (${activeId}) is at ${percent}%, at or above the ${Math.round(plan.ceilingPercent)}% ceiling`;
  }
  if (reason === UnattendedReason.ExitProjected) {
    return `The active account (${activeId}) is at ${percent}%; ${describeProjection(plan, params, now)}`;
  }
  return `The active account (${activeId}) reached ${percent}%; ${describeLeave(plan, now, zone)}`;
}

type Base = Omit<UnattendedDecision, "action" | "reason" | "message">;

/** The harvest is over (the harvested week reset): go back to the origin account, if it will do now. */
function harvestReturnDecision(
  input: UnattendedInput,
  base: Base,
  activeId: AccountId,
  intervalHolds: boolean,
  reserved: boolean,
): UnattendedDecision | null {
  const harvest = input.harvest ?? null;
  if (harvest === null || harvest.harvestedAccountId !== activeId || reserved) return null;
  if (input.now.getTime() < Date.parse(harvest.weekResetsAt)) return null;
  const origin = base.ranking.find(
    (candidate) =>
      candidate.accountId === harvest.returnToAccountId && candidate.tier !== DestinationTier.AboveThreshold,
  );
  // Origin not usable right now: follow the normal rule (the harvest stays recorded and the return may come later).
  if (origin === undefined) return null;
  if (intervalHolds) {
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.MinInterval,
      message: `The harvested week of ${activeId} reset and it can go back to ${origin.accountId}. Less than ${input.config.minMinutesBetweenSwaps} min since the last swap; waiting.`,
    };
  }
  return {
    ...base,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.HarvestReturn,
    to: origin.accountId,
    toWorst: origin.worst,
    message: `The harvested week of ${activeId} reset: going back to ${origin.accountId} (${Math.round(origin.worst.percent)}% used).`,
  };
}

/**
 * Harvest: another account has leftover in a week that resets soon. It does not harvest if the active account is
 * itself already harvesting its own week's leftover, nor take the active account away when it is reserved by someone else.
 */
function harvestDecision(
  input: UnattendedInput,
  base: Base,
  activeSample: UsageSample,
  activeId: AccountId,
  intervalHolds: boolean,
  reserved: boolean,
): UnattendedDecision | null {
  const { config, now } = input;
  if (reserved || !weekExpiryActive(config) || weekHarvestable(activeSample, config, now)) return null;
  // With `burnExpiring` the leftover of an expiring week is spent whatever the runway: it is lost at the reset anyway.
  const target = base.ranking.find(
    (candidate) =>
      candidate.tier === DestinationTier.Harvest &&
      (config.burnExpiring || lastsLongEnough(candidate.runway, config.minRunwayMinutes)),
  );
  if (target === undefined) return null;
  const targetSample = input.usage.get(target.accountId);
  const weekSlack =
    (targetSample === undefined ? null : weekSlackPercent(targetSample, now)) ?? target.slackPercent;
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const phrase = describeHarvest(target, weekSlack, activeId, now, zone);
  // The minimum interval guards against swapping back and forth; a burn never leaves an account before it is
  // blocked, so there is nothing to bounce, and waiting would only waste the leftover.
  if (intervalHolds && !config.burnExpiring) {
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.MinInterval,
      message: `Can harvest: ${phrase}. Less than ${config.minMinutesBetweenSwaps} min since the last swap; waiting.`,
    };
  }
  return {
    ...base,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.HarvestExpiring,
    to: target.accountId,
    toWorst: target.worst,
    message: `Harvest: ${phrase}.`,
  };
}

interface Assessment {
  /** Valid candidates, in order of preference (tier, expiry, headroom, class, id). */
  readonly ranking: readonly DestinationView[];
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
  /** Every account that is not an eligible destination, with its stable code (the excluded ones, those above the threshold, the short-runway ones). */
  readonly rejected: readonly Rejection[];
  /** Accounts out only because of usage (unmeasured ones do not count): used to say when one comes back. */
  readonly limited: readonly { accountId: AccountId; worst: WorstUsage; sample: UsageSample }[];
  /** Result of ordering the eligible destinations by runway (what was skipped, whether none lasts). */
  readonly capacity: { readonly skipped: readonly DestinationView[]; readonly noneLasts: boolean };
}

function profileOf(input: UnattendedInput, accountId: AccountId): BurnProfile | null {
  const learned = learnBurnProfile(input.history?.get(accountId) ?? [], input.now);
  return freshProfile(learned ?? input.burnProfiles?.get(accountId), input.now);
}

function capacityOf(input: UnattendedInput, view: AccountView): AccountCapacity {
  return {
    accountId: view.account.id,
    plan: view.account.plan,
    weightOverride: input.config.capacityWeights[view.account.id] ?? null,
    profile: profileOf(input, view.account.id),
  };
}

/** Sentence for a rejection code, for the human message. */
export function rejectionPhrase(reason: string, zone: string): string {
  if (reason.startsWith(`${RejectionCode.Blocked}-until `)) {
    return `blocked until ${formatInstant(new Date(reason.slice(RejectionCode.Blocked.length + "-until ".length)), zone)}`;
  }
  const phrases: Record<string, string> = {
    [RejectionCode.NotInVault]: "not in the vault",
    [RejectionCode.ExcludedByOwner]: "excluded from automatic swaps by the owner",
    [RejectionCode.SameRealAccount]: "the same real account as the active one",
    [RejectionCode.FoldersUnknown]: "open folders unknown",
    [RejectionCode.FolderPolicy]: "not permitted for the open folders",
    [RejectionCode.Reserved]: "reserved by another holder",
    [RejectionCode.NotMeasured]: "usage not measured",
    [RejectionCode.Blocked]: "blocked by a usage limit",
    [RejectionCode.VaultObsolete]: "vault copy may be stale",
    [RejectionCode.BelowMinSlack]: "headroom below the minimum",
    [RejectionCode.FiveHourAboveThreshold]: "5 h window above the threshold",
    [RejectionCode.WeekAboveThreshold]: "week above the threshold",
    [RejectionCode.ProjectedShortRunway]: "would not last under the current load",
    [RejectionCode.LowerRanked]: "ranked lower",
    [RejectionCode.IdentityMismatch]: "its folder is logged in as another account",
  };
  return phrases[reason] ?? reason;
}

/** " Not chosen: b (blocked until 22:10), c (not measured)." or "" when there is nothing to name. */
function notChosenText(rejected: readonly Rejection[], zone: string): string {
  if (rejected.length === 0) return "";
  const named = rejected.map((entry) => `${entry.accountId} (${rejectionPhrase(entry.reason, zone)})`);
  return ` Not chosen: ${named.join(", ")}.`;
}

/** The sentence about runway that follows the destination: how long it lasts, who was skipped, the warning. */
function capacityText(
  best: DestinationView,
  capacity: Assessment["capacity"],
  minRunwayMinutes: number,
): string {
  const parts: string[] = [];
  if (capacity.noneLasts && best.runway?.minutes != null) {
    const measured = best.runway.loadSource === LoadSource.Measured;
    parts.push(
      `Warning: no candidate ${measured ? "lasts" : "is estimated to last"} ${minRunwayMinutes} min${measured ? " under the current load" : ""}; ${best.accountId} ${measured ? "lasts" : "is estimated to last"} the longest and ${describeRunway(best.runway, "will")}. Checking again soon.`,
    );
  } else {
    const sentence = describeRunway(best.runway);
    if (sentence !== null) parts.push(`${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`);
  }
  const skipped = capacity.skipped.filter((entry) => entry.accountId !== best.accountId);
  if (skipped.length > 0) {
    const estimated = skipped.some((entry) => entry.runway?.loadSource !== LoadSource.Measured);
    const named = skipped
      .map((entry) => `${entry.accountId} (${describeRunwayMinutes(entry.runway?.minutes ?? 0)})`)
      .join(", ");
    parts.push(
      `Skipped for a short runway ${estimated ? "at the estimated load" : "under the current load"}: ${named}.`,
    );
  }
  return parts.length === 0 ? "" : ` ${parts.join(" ")}`;
}

/** Active account at the end of its rope: blocked, a limit just reported, at 99%, or about to overflow. */
const EMERGENCY_PERCENT = 99;
function isEmergency(input: UnattendedInput, worst: WorstUsage, plan: ExitPlan): boolean {
  return (
    worst.window === WorstWindow.Blocked ||
    input.limitHit === true ||
    worst.percent >= EMERGENCY_PERCENT ||
    plan.reachesExitBeforeNextCheck === true ||
    exhaustionImminent(plan, imminentLeadMinutes(input.config))
  );
}

/** Minimum gain over the active account for a destination above the threshold; an emergency takes any lighter one. */
function gainFor(config: AutoConfig, emergency: boolean): number {
  return emergency ? 0 : config.minDestinationGainPercent;
}

/**
 * With `burnExpiring` the accounts whose week is about to reset go first whatever their runway (their leftover is
 * lost at the reset); the others keep the usual order by runway. Without such an account it is `orderByRunway`.
 */
function orderBurnFirst(
  eligible: readonly DestinationView[],
  minRunwayMinutes: number,
): ReturnType<typeof orderByRunway<DestinationView>> {
  const expiring = eligible.filter((candidate) => candidate.tier === DestinationTier.Harvest);
  const rest = orderByRunway(
    eligible.filter((candidate) => candidate.tier !== DestinationTier.Harvest),
    minRunwayMinutes,
  );
  return {
    ordered: [...expiring, ...rest.ordered],
    skipped: rest.skipped,
    noneLasts: expiring.length === 0 && rest.noneLasts,
  };
}

function assessCandidates(
  input: UnattendedInput,
  activeView: AccountView,
  activeSample: UsageSample,
  activeWorst: WorstUsage,
  emergency: boolean,
): Assessment {
  const { config, now } = input;
  const threshold = config.thresholdPercent;
  const activeHash = activeView.account.accountHash;
  const excluded: { accountId: AccountId; reason: string }[] = [];
  const rejected: Rejection[] = [];
  const reject = (accountId: AccountId, sentence: string, code: string): void => {
    excluded.push({ accountId, reason: sentence });
    rejected.push({ accountId, reason: code });
  };
  const limited: { accountId: AccountId; worst: WorstUsage; sample: UsageSample }[] = [];
  const ranking: DestinationView[] = [];
  const activeCapacity = capacityOf(input, activeView);
  const measuredLoad = activeLoadOf(
    activeSample,
    input.history?.get(activeView.account.id) ?? [],
    config,
    now,
  );
  // Sessions are open when folders were seen or could not be listed; with none, an idle account invents no risk.
  const sessionsOpen = input.folders.length > 0 || input.foldersUnknown;
  for (const view of input.views) {
    const account = view.account;
    if (account.id === activeView.account.id) continue;
    if (input.excludedAccounts?.includes(account.id) === true) {
      reject(account.id, "excluded from automatic swaps by the owner", RejectionCode.ExcludedByOwner);
      continue;
    }
    if (view.identityIssue !== null) {
      reject(account.id, view.identityIssue.reason, RejectionCode.IdentityMismatch);
      continue;
    }
    if (view.vault === null) {
      reject(account.id, "not in the vault", RejectionCode.NotInVault);
      continue;
    }
    if (activeHash !== null && account.accountHash === activeHash) {
      reject(account.id, "is the same real account as the active one", RejectionCode.SameRealAccount);
      continue;
    }
    if (input.foldersUnknown && account.class !== config.preferClass) {
      reject(
        account.id,
        "could not see the folders of the open sessions; only the preferred class is a candidate",
        RejectionCode.FoldersUnknown,
      );
      continue;
    }
    const denied = firstDenied(input, account);
    if (denied !== null) {
      reject(account.id, denied, RejectionCode.FolderPolicy);
      continue;
    }
    if (heldByOther(input.reservations, view, input.views, now) !== undefined) {
      reject(account.id, "reserved by another holder", RejectionCode.Reserved);
      continue;
    }
    const { sample, worst } = readingOf(input, account.id);
    if (sample === undefined || worst === null) {
      reject(account.id, "usage not measured", RejectionCode.NotMeasured);
      continue;
    }
    if (worst.window === WorstWindow.Blocked) {
      const until = blockState(sample, now).until;
      reject(
        account.id,
        "blocked by a usage limit",
        until === null ? RejectionCode.Blocked : `${RejectionCode.Blocked}-until ${until.toISOString()}`,
      );
      limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    // A stale copy only rules the account out as a candidate to enter now. Above the threshold, its
    // comeback time still counts for saying when some account comes back.
    if (view.vault.copyObsolete && view.vault.state === VaultState.Parked) {
      reject(
        account.id,
        "the vault copy may be stale (the token may have been refreshed elsewhere); log into it once to refresh the copy",
        RejectionCode.VaultObsolete,
      );
      if (worst.percent >= threshold) limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    // A candidate whose week (or 5 h) is unknown is not known to be free: the weekly limit would only show up
    // after the swap. A blocked account was handled above; this only rules out the unmeasured ones.
    if (!bothWindowsMeasured(sample)) {
      excluded.push({
        accountId: account.id,
        reason: "the 5 h or the weekly usage was not measured; not counted as free",
      });
      continue;
    }
    // Real headroom: what is left before ANY window stops the account, not just the worst window's leftover.
    const candidateParams = withLearnedWeekRatio(config, input.history?.get(account.id) ?? []);
    const slack = effectiveSlack(sample, now, candidateParams)?.slackPercent ?? FULL_PERCENT - worst.percent;
    const minSlack = emergency ? config.emergencySlackPercent : config.minCandidateSlackPercent;
    if (slack < minSlack) {
      reject(
        account.id,
        `headroom of ${Math.round(slack)}%, below the ${minSlack}% minimum to receive the slot`,
        RejectionCode.BelowMinSlack,
      );
      if (worst.percent >= threshold) limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    const destination = destinationOf(account.id, account.class, sample, worst, candidateParams, now);
    const candidateCapacity = capacityOf(input, view);
    const ratio = capacityRatio(activeCapacity, candidateCapacity);
    const load = loadForCandidate(measuredLoad, {
      active: activeCapacity,
      candidate: candidateCapacity,
      ratio,
      floorPerMinute: config.unknownLoadPercentPerMinute,
      sessionsOpen,
    });
    const runway = load === null ? null : estimateRunway(sample, now, load, ratio);
    ranking.push({ ...destination, runway });
  }
  ranking.sort(compareDestinations(config.preferClass));
  const gain = gainFor(config, emergency);
  const eligible = ranking.filter(
    (candidate) => pickDestination([candidate], activeWorst, gain) !== undefined,
  );
  const order =
    config.burnExpiring && weekExpiryActive(config)
      ? orderBurnFirst(eligible, config.minRunwayMinutes)
      : orderByRunway(eligible, config.minRunwayMinutes);
  const rest = ranking.filter((candidate) => !eligible.includes(candidate));
  for (const candidate of rest) {
    rejected.push({
      accountId: candidate.accountId,
      reason:
        candidate.worst.window === WorstWindow.Week
          ? RejectionCode.WeekAboveThreshold
          : RejectionCode.FiveHourAboveThreshold,
    });
  }
  for (const candidate of order.skipped) {
    rejected.push({ accountId: candidate.accountId, reason: RejectionCode.ProjectedShortRunway });
  }
  return {
    ranking: [...order.ordered, ...rest],
    excluded,
    rejected,
    limited,
    capacity: { skipped: order.skipped, noneLasts: order.noneLasts },
  };
}

/**
 * What a candidate's usage is known to be. The current measurement; when there is none (a parked account that
 * `/usage` cannot reach, or one whose cache entry expired) the latest earlier measurement of the history. Usage
 * does not drop before a reset and a window whose reset has passed counts as zero, so an old reading either still
 * holds or has become better: a blocked account is back as soon as its reset passes, without a new reading.
 */
export function readingOf(
  input: UnattendedInput,
  accountId: AccountId,
): { sample: UsageSample | undefined; worst: WorstUsage | null } {
  const current = input.usage.get(accountId);
  const worst = worstUsage(current, input.now);
  if (current !== undefined && worst !== null) return { sample: current, worst };
  const earlier = (input.history?.get(accountId) ?? [])
    .filter((sample) => hasUsageData(sample) && Date.parse(sample.measuredAt) <= input.now.getTime())
    .at(-1);
  // A recent reading stands in for one that failed. An old one only does when the account was at its limit then:
  // it was idle, so once the reset has passed it is free; a low old reading says nothing about the usage since.
  if (
    earlier !== undefined &&
    input.now.getTime() - Date.parse(earlier.measuredAt) > MAX_CANDIDATE_STALE_MS
  ) {
    const then = worstUsage(earlier, new Date(earlier.measuredAt));
    if (then === null || then.percent < input.config.thresholdPercent) return { sample: current, worst };
  }
  const earlierWorst = worstUsage(earlier, input.now);
  return earlier === undefined || earlierWorst === null
    ? { sample: current, worst }
    : { sample: earlier, worst: earlierWorst };
}

/** Reason of the first open folder that the policy denies for the account; null = permitted in all. */
function firstDenied(input: UnattendedInput, account: AccountView["account"]): string | null {
  if (input.folders.length === 0) {
    return isPermitted(input.policy.defaultAllowed, account)
      ? null
      : "the policy default rule does not accept this account";
  }
  for (const folder of input.folders) {
    const verdict = checkFolderPolicy(input.policy, folder, account, input.userHome);
    if (!verdict.allowed) return `policy: ${verdict.reason}`;
  }
  return null;
}

export function heldByOther(
  reservations: readonly Reservation[],
  target: AccountView,
  views: readonly AccountView[],
  now: Date,
): Reservation | undefined {
  return reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > now.getTime() &&
      views.some(
        (view) =>
          view.account.id === reservation.accountId &&
          (view.account.id === target.account.id ||
            (target.account.accountHash !== null && view.account.accountHash === target.account.accountHash)),
      ),
  );
}

interface Comeback {
  readonly at: Date | null;
  readonly accountId: AccountId | null;
  readonly waiting: readonly AccountId[];
}

/** When the first usage-limited account drops back below the threshold (reset of the window holding it). */
function comebackOf(
  input: UnattendedInput,
  activeView: AccountView,
  activeWorst: WorstUsage,
  threshold: number,
  limited: Assessment["limited"],
): Comeback {
  const activeSample = input.usage.get(activeView.account.id);
  const entries = [
    ...(activeSample === undefined
      ? []
      : [{ accountId: activeView.account.id, worst: activeWorst, sample: activeSample }]),
    ...limited,
  ];
  let best: { at: Date; accountId: AccountId } | null = null;
  for (const entry of entries) {
    const at = returnTime(entry.sample, input.now, threshold);
    if (at !== null && (best === null || at.getTime() < best.at.getTime())) {
      best = { at, accountId: entry.accountId };
    }
  }
  return {
    at: best?.at ?? null,
    accountId: best?.accountId ?? null,
    waiting: entries.map((entry) => entry.accountId),
  };
}

/** Instant when the windows holding the account (>= threshold or block) will have reset. */
function returnTime(sample: UsageSample, now: Date, threshold: number): Date | null {
  const block = blockState(sample, now);
  const holding = [
    { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt },
    { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt },
  ].filter(
    (window) =>
      effectivePercent(window.percent, window.resetsAt, now) !== null &&
      (effectivePercent(window.percent, window.resetsAt, now) ?? 0) >= threshold,
  );
  const resets = holding.flatMap((window) =>
    window.resetsAt !== null && Date.parse(window.resetsAt) > now.getTime()
      ? [Date.parse(window.resetsAt)]
      : [],
  );
  if (resets.length > 0) return new Date(Math.max(...resets));
  return block.blocked ? block.until : null;
}

/** The config with this account's own week-per-5 h cost when its history is long enough to learn it (kept sane). */
export function withLearnedWeekRatio<T extends AutoConfig>(config: T, history: readonly UsageSample[]): T {
  const learned = learnWeekPerFiveHourPoint(history);
  if (learned === null) return config;
  return { ...config, weekPerFiveHourPoint: Math.min(1, Math.max(0.02, learned)) };
}

/** At or above this the active account counts as spent for `allSpentDecision` (a blocked one always does). */
const SPENT_PERCENT = 99;

/**
 * Every account is spent (the active one blocked or at 99% or more, nobody else has headroom): the slot goes to the
 * account that returns first, so that the moment it resets it is already the one in use and nothing has to be
 * swapped (or noticed) at that instant. null when the active account is itself the first to return (it stays), when
 * no return time is known for another account, or when the minimum interval between swaps holds a non-blocked move.
 * No ping-pong: after the move the active account is the one that returns first, so the rule no longer fires.
 */
function allSpentDecision(
  input: UnattendedInput,
  activeView: AccountView,
  activeWorst: WorstUsage,
  assessment: Assessment,
  base: Omit<UnattendedDecision, "action" | "reason" | "message">,
  blocked: boolean,
  intervalHolds: boolean,
  zone: string,
): UnattendedDecision | null {
  if (!input.config.moveToFirstReturn) return null;
  if (!blocked && activeWorst.percent < SPENT_PERCENT) return null;
  if (intervalHolds && !blocked) return null;
  const obsolete = new Set(
    assessment.rejected
      .filter((entry) => entry.reason === RejectionCode.VaultObsolete)
      .map((entry) => entry.accountId),
  );
  const usable = assessment.limited.filter((entry) => !obsolete.has(entry.accountId));
  const comeback = comebackOf(input, activeView, activeWorst, input.config.thresholdPercent, usable);
  if (comeback.accountId === null || comeback.at === null || comeback.accountId === activeView.account.id)
    return null;
  const target = usable.find((entry) => entry.accountId === comeback.accountId);
  if (target === undefined) return null;
  return {
    ...base,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.ExitAllSpent,
    to: target.accountId,
    toWorst: target.worst,
    comebackAt: comeback.at,
    comebackAccountId: target.accountId,
    waitingAccountIds: comeback.waiting,
    message: `Every account is spent; ${target.accountId} returns first, at ${formatInstant(comeback.at, zone)}, so the slot moves to it now and no swap is needed when it resets.`,
  };
}
