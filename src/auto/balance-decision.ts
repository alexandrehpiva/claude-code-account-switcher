// Balance mode (see docs/SMART-SWAP.md, "Balance mode"): keeps the accounts at a similar load, with room left in
// both windows, instead of using one account until the threshold and then the next. Pure: no disk, no clock of its
// own. It is added next to the standard decision, takes the same input and returns the same decision; the standard
// decision stays the default and is not changed by it.
import type { AccountId, UsageSample } from "../core/types.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import { describeDuration, weekExpiring } from "./smart-swap.js";
import {
  DestinationTier,
  type DestinationView,
  decideUnattended,
  heldByOther,
  RejectionCode,
  readingOf,
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
  UnattendedReason,
} from "./unattended-decision.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;

/** Environment variable that picks the decision of a process: `balance` or `standard`. Anything else is `standard`. */
export const AUTO_MODE_ENV = "CCA_AUTO_MODE";

export const AutoMode = { Standard: "standard", Balance: "balance" } as const;
export type AutoMode = (typeof AutoMode)[keyof typeof AutoMode];

/** What `CCA_AUTO_MODE` asks for; unset, empty or unrecognised means the standard decision (the official behaviour). */
export function autoModeFromEnv(env: Readonly<Record<string, string | undefined>>): AutoMode {
  return env[AUTO_MODE_ENV]?.trim().toLowerCase() === AutoMode.Balance ? AutoMode.Balance : AutoMode.Standard;
}

/** The decision function of a mode: the standard one unless balance was asked for. */
export function decisionOf(mode: AutoMode): (input: UnattendedInput) => UnattendedDecision {
  return mode === AutoMode.Balance ? (input) => decideBalanced(input) : decideUnattended;
}

/** How the two windows of an account become one pressure number. */
export const PressureMode = {
  /** The tighter of the two windows (the week counted `weekWeight` times). */
  Max: "max",
  /** The mean of the two (the week counted `weekWeight` times). */
  Mean: "mean",
} as const;
export type PressureMode = (typeof PressureMode)[keyof typeof PressureMode];

export interface BalanceParams {
  /** The slot leaves the active account when its pressure is at least this many points above the lightest account's. */
  readonly spreadPoints: number;
  /** Below this pressure (in %) the active account is never left for balance: small differences are noise. */
  readonly floorPercent: number;
  /** The week's usage counts this many times in the pressure (a point of week is worth more than a point of 5 h). */
  readonly weekWeight: number;
  readonly pressureMode: PressureMode;
  /** Minimum minutes between two swaps; null = the one in `auto.json`. */
  readonly minMinutesBetweenSwaps: number | null;
  /**
   * "Use the week that is about to expire": on, an account whose week resets soon with leftover is spent first (the
   * standard burn and harvest) and balance works on the other accounts; off, there is no burn and no harvest.
   */
  readonly weekExpiryEnabled: boolean;
}

/** Calibrated on synthetic loads (see tools/sim/README.md): not a measurement of real accounts. */
export const DEFAULT_BALANCE_PARAMS: BalanceParams = {
  spreadPoints: 25,
  floorPercent: 15,
  weekWeight: 1.5,
  pressureMode: PressureMode.Max,
  minMinutesBetweenSwaps: null,
  weekExpiryEnabled: true,
};

/** Reasons whose swap is a forced exit of the standard decision: the lightest account receives the slot, not the first in its order. */
const FORCED_EXITS: ReadonlySet<string> = new Set([
  UnattendedReason.ExitThreshold,
  UnattendedReason.ExitCeiling,
  UnattendedReason.ExitProjected,
  UnattendedReason.ExitBlocked,
]);

/** How loaded an account is, in points: 100 when blocked, otherwise by `pressureMode` over the 5 h window and the week. */
export function balancePressure(sample: UsageSample, now: Date, params: BalanceParams): number {
  if (blockState(sample, now).blocked) return FULL_PERCENT;
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now) ?? 0;
  const week = (effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now) ?? 0) * params.weekWeight;
  return params.pressureMode === PressureMode.Mean ? (five + week) / 2 : Math.max(five, week);
}

/** The input the standard decision sees under balance: same limits, no class return, expiry switched as asked, own interval. */
function standardInputOf(input: UnattendedInput, params: BalanceParams): UnattendedInput {
  const config = {
    ...input.config,
    // Going back to the preferred class would pull load onto one class and undo the balance.
    returnMarginPercent: FULL_PERCENT,
    minMinutesBetweenSwaps: params.minMinutesBetweenSwaps ?? input.config.minMinutesBetweenSwaps,
    ...(params.weekExpiryEnabled ? {} : { burnExpiring: false, harvestWeekHours: 0 }),
  };
  return { ...input, config };
}

/** Destinations of the decision that are real candidates now (not rejected, not a harvest, which the expiry layer owns). */
function poolOf(decision: UnattendedDecision): readonly DestinationView[] {
  const out = new Set(
    decision.rejected.filter((entry) => entry.reason !== RejectionCode.LowerRanked).map((e) => e.accountId),
  );
  return decision.ranking.filter(
    (candidate) => !out.has(candidate.accountId) && candidate.tier !== DestinationTier.Harvest,
  );
}

interface Scored {
  readonly view: DestinationView;
  readonly pressure: number;
}

function lightest(
  pool: readonly DestinationView[],
  input: UnattendedInput,
  params: BalanceParams,
): Scored | undefined {
  let best: Scored | undefined;
  for (const view of pool) {
    const { sample } = readingOf(input, view.accountId);
    if (sample === undefined) continue;
    const pressure = balancePressure(sample, input.now, params);
    if (best === undefined || pressure < best.pressure) best = { view, pressure };
  }
  return best;
}

function describeBalance(
  from: AccountId,
  fromPressure: number,
  to: AccountId,
  toPressure: number,
  params: BalanceParams,
): string {
  const gap = Math.round(fromPressure - toPressure);
  return `Balance: ${from} is at ${Math.round(fromPressure)}% of pressure and ${to} at ${Math.round(toPressure)}%, ${gap} points lighter (the margin is ${params.spreadPoints})`;
}

/**
 * The decision under balance mode, in layers that never contradict each other:
 * 1. Hard limits (the standard decision): blocked, the ceiling, the threshold, the projection, an unmeasured account,
 *    every account spent. They decide as always; only the destination of the exit changes, to the lightest account.
 * 2. Week about to expire (when `weekExpiryEnabled`): the standard burn and harvest. An account in that window is
 *    spent first and is not part of the balance, so the two forces never pull the same account in opposite ways.
 * 3. Balance: when nothing above forces a move, the slot goes to the lightest account once the active one is
 *    `spreadPoints` heavier and above `floorPercent`, at most once per minimum interval, and never from a reserved
 *    account.
 */
export function decideBalanced(
  input: UnattendedInput,
  params: BalanceParams = DEFAULT_BALANCE_PARAMS,
): UnattendedDecision {
  const decision = decideUnattended(standardInputOf(input, params));
  if (decision.action === UnattendedAction.Swap && FORCED_EXITS.has(decision.reason)) {
    return repickDestination(input, decision, params);
  }
  if (decision.action !== UnattendedAction.Keep || decision.reason !== UnattendedReason.ActiveWithinLimit) {
    return decision;
  }
  return balanceStep(input, decision, params);
}

/** A forced exit goes to the lightest valid account; an expiring (harvest) destination of the standard order stays first. */
function repickDestination(
  input: UnattendedInput,
  decision: UnattendedDecision,
  params: BalanceParams,
): UnattendedDecision {
  const chosen = decision.ranking.find((candidate) => candidate.accountId === decision.to);
  if (chosen === undefined || chosen.tier === DestinationTier.Harvest) return decision;
  const best = lightest(poolOf(decision), input, params);
  if (best === undefined || best.view.accountId === decision.to) return decision;
  return {
    ...decision,
    to: best.view.accountId,
    toWorst: best.view.worst,
    toRunway: best.view.runway ?? null,
    message: `${decision.message} Balance: the lightest account is ${best.view.accountId}, at ${Math.round(best.pressure)}%; going there.`,
  };
}

function balanceStep(
  input: UnattendedInput,
  decision: UnattendedDecision,
  params: BalanceParams,
): UnattendedDecision {
  const activeId = input.activeAccountId;
  const activeSample = activeId === null ? undefined : input.usage.get(activeId);
  const activeView = input.views.find((view) => view.account.id === activeId);
  if (activeId === null || activeSample === undefined || activeView === undefined) return decision;
  if (heldByOther(input.reservations, activeView, input.views, input.now) !== undefined) return decision;
  // The account whose week is about to expire is spent, not balanced: the expiry layer owns it.
  const burning = params.weekExpiryEnabled && input.config.burnExpiring;
  if (burning && weekExpiring(activeSample, input.config, input.now)) {
    return {
      ...decision,
      message: `${decision.message} Its week is about to reset: not moving it for balance.`,
    };
  }
  const activePressure = balancePressure(activeSample, input.now, params);
  if (activePressure < params.floorPercent) return decision;
  const best = lightest(poolOf(decision), input, params);
  if (best === undefined || activePressure - best.pressure < params.spreadPoints) return decision;
  const minutes = params.minMinutesBetweenSwaps ?? input.config.minMinutesBetweenSwaps;
  const sinceSwap = input.lastSwapAt === null ? null : input.now.getTime() - input.lastSwapAt.getTime();
  const reason = describeBalance(activeId, activePressure, best.view.accountId, best.pressure, params);
  if (sinceSwap !== null && sinceSwap < minutes * MS_PER_MINUTE) {
    return {
      ...decision,
      reason: UnattendedReason.MinInterval,
      message: `${reason}; it could move there, but only ${describeDuration(sinceSwap)} have passed since the last swap; waiting.`,
    };
  }
  return {
    ...decision,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.BalanceSpread,
    to: best.view.accountId,
    toWorst: best.view.worst,
    toRunway: best.view.runway ?? null,
    message: `${reason}; moving the slot to ${best.view.accountId}.`,
  };
}
