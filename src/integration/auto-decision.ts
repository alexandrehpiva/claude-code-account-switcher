import { type AutoConfig, defaultAutoConfig } from "../auto/auto-config.js";
import {
  compareDestinations,
  describeDestination,
  describeLeave,
  describeStay,
  destinationOf,
  percentLabel,
  pickDestination,
  planExit,
} from "../auto/smart-swap.js";
import { exitVerdict, UnattendedReason, WorstWindow, worstUsage } from "../auto/unattended-decision.js";
import type { AccountId, ClockPort, Reservation, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import { chooseAccount, Urgency } from "../policy/choose.js";
import type { Policy } from "../policy/schema.js";
import type { AccountView } from "./slot-model.js";

/** Default threshold: swap when the 5 h window goes past this (in %) or the account is blocked. */
export const DEFAULT_SWITCH_THRESHOLD_PERCENT = 90;
/** At or above this the active account is in an emergency (see the unattended decision). */
const EMERGENCY_PERCENT = 99;
const FULL_PERCENT = 100;

export const AutoAction = { Keep: "keep", Swap: "swap", Undecided: "undecided" } as const;
export type AutoAction = (typeof AutoAction)[keyof typeof AutoAction];

export const AutoReason = {
  /** The vault has no active account in the slot: there is nothing to leave from. */
  NoActiveAccount: "no-active-account",
  /** The active account was not measured: no blind swapping. */
  ActiveNotMeasured: "active-not-measured",
  ActiveWithinLimit: "active-within-limit",
  /** Another holder reserved the active account: swapping the slot would take it away from them. */
  ActiveReserved: "active-reserved",
  /** The active account went past the threshold but no permitted candidate has headroom. */
  NoCandidate: "no-candidate",
  ActiveOverThreshold: "active-over-threshold",
  ActiveBlocked: "active-blocked",
  /** Above the threshold, but the reset of the window holding the active account is near: stay on it until close to the limit. */
  StayNearReset: "stay-near-reset",
  /** A window of the active account is at or above the absolute ceiling, though the threshold alone would not have left yet. */
  ActiveAtCeiling: "active-at-ceiling",
} as const;
export type AutoReason = (typeof AutoReason)[keyof typeof AutoReason];

export interface AutoInput {
  readonly folder: string;
  readonly thresholdPercent: number;
  readonly views: readonly AccountView[];
  /** Active account in the slot according to the vault. */
  readonly activeAccountId: AccountId | null;
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly clock: ClockPort;
  readonly userHome: string;
  /** Who is deciding; a reservation by the holder itself does not count against it. */
  readonly holder?: string;
  readonly timeZone?: string;
  /** Accounts the owner keeps out of automatic choices (`account set-auto-swap <id> off`). */
  readonly excludedAccounts?: readonly AccountId[];
}

export interface AutoDecision {
  readonly action: AutoAction;
  readonly reason: AutoReason;
  readonly from: AccountId | null;
  /** Destination account when `action` = swap. */
  readonly to: AccountId | null;
  readonly fiveHourPercent: number | null;
  readonly blocked: boolean;
  readonly thresholdPercent: number;
  /** Sentence in English explaining the decision. */
  readonly message: string;
  /** Candidates left out, with the reason (text in English). */
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
}

/**
 * Decides whether the account active in the slot should be swapped. Pure (no disk, no clock of its own).
 * It uses the same exit plan and the same destination order as the auto-swap (see docs/SMART-SWAP.md):
 * the active account's worst window (5 h or week) reaching the threshold (>=) with the reset far away, or
 * the ceiling with the reset near, or the active account being blocked. Without history there is no projection;
 * no harvest (that belongs to the job). The candidate is the one `chooseAccount` returns (vault, folder policy,
 * reservation, block); the order is by tier and by the headroom that expires first.
 */
export function decideAuto(input: AutoInput): AutoDecision {
  const now = input.clock.now();
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const base = {
    from: input.activeAccountId,
    to: null,
    thresholdPercent: input.thresholdPercent,
    excluded: [],
  };
  const activeView = input.views.find((view) => view.account.id === input.activeAccountId);
  if (input.activeAccountId === null || activeView === undefined) {
    return {
      ...base,
      action: AutoAction.Undecided,
      reason: AutoReason.NoActiveAccount,
      fiveHourPercent: null,
      blocked: false,
      message:
        "I do not know which account is active in the default slot (the vault has no active account recorded). Store the slot's account with `cca vault import <id> --from slot`.",
    };
  }
  const sample = input.usage.get(input.activeAccountId);
  const block = sample ? blockState(sample, now) : { blocked: false, until: null };
  const fivePercent = sample ? effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now) : null;
  const common = { ...base, fiveHourPercent: fivePercent, blocked: block.blocked };
  const worst = worstUsage(sample, now);
  const params: AutoConfig = { ...defaultAutoConfig(), thresholdPercent: input.thresholdPercent };
  const plan = sample === undefined || worst === null ? null : planExit(sample, worst, params, now, []);
  if (worst === null || plan === null) {
    return {
      ...common,
      action: AutoAction.Keep,
      reason: AutoReason.ActiveNotMeasured,
      message: `The active account's (${input.activeAccountId}) usage was not measured; not swapping blindly. Run \`cca status --live\` and try again.`,
    };
  }
  const percent = percentLabel(worst.percent);
  const verdict = exitVerdict(plan, worst, block.blocked);
  const leaving = verdict !== null;
  if (!leaving) {
    const stay = describeStay(plan, now, zone);
    const nearReset = worst.percent >= input.thresholdPercent;
    return {
      ...common,
      action: AutoAction.Keep,
      reason: nearReset ? AutoReason.StayNearReset : AutoReason.ActiveWithinLimit,
      message: nearReset
        ? `The active account (${input.activeAccountId}) is at ${percent}% (threshold ${input.thresholdPercent}%); ${stay}; keeping it.`
        : `The active account (${input.activeAccountId}) is at ${percent}%, below the ${input.thresholdPercent}% threshold; ${stay}; keeping it.`,
    };
  }
  const atCeiling = verdict?.reason === UnattendedReason.ExitCeiling;
  const why = block.blocked
    ? `is blocked${block.until ? ` until ${formatInstant(block.until, zone)}` : ""}`
    : atCeiling
      ? `is at ${percent}%, at or above the ${Math.round(plan.ceilingPercent)}% ceiling`
      : `reached ${percent}%; ${describeLeave(plan, now, zone)}`;
  const activeHash = activeView.account.accountHash;
  const heldBy = reservationHeldByOther(input, activeView, now);
  if (heldBy !== undefined && !block.blocked) {
    return {
      ...common,
      action: AutoAction.Keep,
      reason: AutoReason.ActiveReserved,
      message: `The active account (${input.activeAccountId}) ${why}, but it is reserved by ${heldBy.holder}; swapping the slot would take it away from them. Keeping it.`,
    };
  }

  const candidates = input.views.filter(
    (view) =>
      view.vault !== null &&
      view.identityIssue === null &&
      view.account.id !== input.activeAccountId &&
      (activeHash === null || view.account.accountHash !== activeHash),
  );
  // chooseAccount still owns the folder policy, the reservation and the exclusions; the destination order is the
  // same as the job's (tier, headroom that expires first). No harvest here: the manual `cca auto` only decides the active account's exit.
  const choice = chooseAccount({
    folder: input.folder,
    urgency: Urgency.Background,
    ...(input.holder === undefined ? {} : { holder: input.holder }),
    accounts: candidates.map((view) => view.account),
    usage: input.usage,
    policy: input.policy,
    reservations: input.reservations,
    now,
    userHome: input.userHome,
    timeZone: zone,
    ...(input.excludedAccounts === undefined ? {} : { excludedAccounts: input.excludedAccounts }),
  });
  const classOf = new Map(candidates.map((view) => [view.account.id, view.account.class]));
  const responding = choice.ranking.flatMap((entry) => {
    const candidateSample = input.usage.get(entry.accountId);
    const candidateWorst = worstUsage(candidateSample, now);
    const accountClass = classOf.get(entry.accountId);
    if (candidateSample === undefined || candidateWorst === null || accountClass === undefined) return [];
    if (candidateWorst.window === WorstWindow.Blocked) return [];
    return [{ accountId: entry.accountId, accountClass, sample: candidateSample, worst: candidateWorst }];
  });
  // Blocked or at 99%: any measured headroom of the emergency floor will do, and any lighter account.
  const emergency = block.blocked || worst.percent >= EMERGENCY_PERCENT;
  const minSlack = emergency ? params.emergencySlackPercent : params.minCandidateSlackPercent;
  const tooTight = responding.filter((entry) => FULL_PERCENT - entry.worst.percent < minSlack);
  const ranking = responding
    .filter((entry) => !tooTight.includes(entry))
    .map((entry) =>
      destinationOf(entry.accountId, entry.accountClass, entry.sample, entry.worst, params, now),
    )
    .sort(compareDestinations(params.preferClass));
  const excluded = [
    ...choice.excluded,
    ...tooTight.map((entry) => ({
      accountId: entry.accountId,
      reason: `headroom of ${Math.round(FULL_PERCENT - entry.worst.percent)}%, below the ${minSlack}% minimum to receive the slot`,
    })),
  ];
  const chosen = pickDestination(ranking, worst, emergency ? 0 : params.minDestinationGainPercent);
  const reason = block.blocked
    ? AutoReason.ActiveBlocked
    : atCeiling
      ? AutoReason.ActiveAtCeiling
      : AutoReason.ActiveOverThreshold;
  if (chosen === undefined) {
    const keepsUntilLimit = responding.length > 0;
    return {
      ...common,
      excluded,
      action: AutoAction.Keep,
      reason: AutoReason.NoCandidate,
      message: keepsUntilLimit
        ? `The active account (${input.activeAccountId}) ${why}, but no other responsive account is lighter. Staying on it until the limit.`
        : `The active account (${input.activeAccountId}) ${why}, but no account stored in the vault is permitted for this folder and still responding. Keeping it.`,
    };
  }
  return {
    ...common,
    excluded,
    action: AutoAction.Swap,
    reason,
    to: chosen.accountId,
    message: `The active account (${input.activeAccountId}) ${why}. ${describeDestination(chosen, now, zone, "Proposing to swap the slot to")}.`,
  };
}

function reservationHeldByOther(input: AutoInput, active: AccountView, now: Date): Reservation | undefined {
  return input.reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > now.getTime() &&
      reservation.holder !== input.holder &&
      input.views.some(
        (view) =>
          view.account.id === reservation.accountId &&
          (view.account.id === active.account.id ||
            (active.account.accountHash !== null && view.account.accountHash === active.account.accountHash)),
      ),
  );
}
