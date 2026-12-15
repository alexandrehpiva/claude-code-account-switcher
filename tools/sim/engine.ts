// Discrete-time engine: one step per minute, fictitious accounts, the real decision of cca on the schedule the real
// job would follow. Deterministic: the same scenario and algorithm give the same metrics, byte for byte.
import { checkIntervalAfter } from "../../src/auto/check-interval.js";
import { UnattendedAction, type UnattendedDecision } from "../../src/auto/unattended-decision.js";
import { CHECK_SLACK_MS } from "../../src/auto/unattended-run.js";
import type { AccountRecord, UsageSample } from "../../src/core/types.js";
import { buildAccountViews } from "../../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../../src/policy/schema.js";
import { SourceKind, VaultState } from "../../src/swap/constants.js";
import { emptyState, type SwapState } from "../../src/swap/state-store.js";
import type { BuiltAlgorithm } from "./algorithms.js";
import {
  buildDemand,
  buildLoginExpiries,
  buildMeasureFailures,
  FIVE_HOUR_MINUTES,
  initialStates,
  isExpiredAt,
  MINUTES_PER_DAY,
  MINUTES_PER_WEEK,
  type ScenarioSpec,
} from "./model.js";

/** Monday 00:00 UTC: minute 0 of every run (the profiles read the minute of the week from it). */
export const EPOCH_MS = Date.parse("2026-12-14T00:00:00.000Z");
const MS_PER_MINUTE = 60_000;
const INACTIVE_REFRESH_MINUTES = 4;
const HISTORY_LIMIT = 100;
const HISTORY_MINUTES = 360;
const FULL = 100;
const FULL_EPSILON = 1e-9;
const BLOCKED_ROOM_UNITS = 1e-6;
const HOME = "/home/sim";

export interface TracePoint {
  readonly minute: number;
  readonly slot: string;
  readonly five: Readonly<Record<string, number>>;
  readonly week: Readonly<Record<string, number>>;
}

export interface SimulationMetrics {
  readonly scenario: string;
  readonly algorithm: string;
  readonly seed: number;
  readonly days: number;
  /** Minutes in which at least one account sat at 100% in its 5 h window, in its week, or in either. */
  readonly fiveHourFullMinutes: number;
  readonly weekFullMinutes: number;
  readonly anyFullMinutes: number;
  /** Times an account went from below to 100% (5 h or week). */
  readonly blockEvents: number;
  /** Minutes with demand in which the work was stopped (the slot account had no room). */
  readonly stalledMinutes: number;
  readonly demandUnits: number;
  readonly servedUnits: number;
  readonly unservedUnits: number;
  /** Share of the demand that could not be served (0 to 1). */
  readonly unservedShare: number;
  readonly overheadUnits: number;
  /** Mean leftover (% of the week) at the end of each full week of each account: capacity that expired unused. */
  readonly weekLeftoverPercent: number;
  /** Units of week capacity that expired unused in full weeks (leftover at the reset, in units of work). */
  readonly weekWastedUnits: number;
  /** Share of the fleet's weekly capacity that was used (served plus overhead). */
  readonly utilization: number;
  /** Mean, over the minutes, of the spread (standard deviation) of the weekly percentage among the accounts. */
  readonly weekSpread: number;
  /** The same for the tighter window of each account. */
  readonly worstSpread: number;
  /** Standard deviation, at the end, of each account's share of its own weekly capacity that was consumed. */
  readonly consumptionSpread: number;
  readonly swaps: number;
  readonly swapsPerDay: number;
  /** Mean room (100 minus the tighter window) of the account in the slot while there was demand. */
  readonly meanSlotHeadroom: number;
  /** 5th percentile of the same: the bad hours. */
  readonly p05SlotHeadroom: number;
  /** The least room the slot account ever had while there was demand. */
  readonly minSlotHeadroom: number;
  /** Mean, over the minutes, of the least room among all accounts. */
  readonly meanMinHeadroom: number;
  readonly decisions: number;
  readonly wallMs: number;
  readonly trace?: readonly TracePoint[];
}

export interface RunOptions {
  /** Record account percentages every `everyMinutes` between the two minutes (for plots). */
  readonly trace?: { readonly fromMinute: number; readonly toMinute: number; readonly everyMinutes: number };
}

interface Account {
  readonly id: string;
  readonly size: number;
  readonly wpf: number;
  five: number;
  fiveResetAt: number | null;
  week: number;
  weekResetAt: number;
  full: boolean;
  /** Per minute, for the delayed reading. */
  readonly fiveSeries: Float32Array;
  readonly weekSeries: Float32Array;
  readonly fiveResetSeries: Float64Array;
  readonly weekResetSeries: Float64Array;
  consumedUnits: number;
  fullWeeks: number;
  leftoverSum: number;
}

function iso(minute: number): string {
  return new Date(EPOCH_MS + minute * MS_PER_MINUTE).toISOString();
}

function recordOf(account: ScenarioSpec["accounts"][number]): AccountRecord {
  return {
    id: account.id,
    label: account.id,
    configDir: null,
    accountHash: account.id
      .replace(/[^a-z0-9]/g, "")
      .padEnd(6, "0")
      .slice(0, 6),
    orgName: null,
    orgType: null,
    plan: account.plan,
    emailMasked: null,
    hasExtraUsage: null,
    class: account.class,
    vaulted: false,
  };
}

function stateOf(
  records: readonly AccountRecord[],
  activeId: string,
  obsolete: ReadonlySet<string>,
): SwapState {
  const entry = (record: AccountRecord): SwapState["accounts"][string] => ({
    state: record.id === activeId ? VaultState.Active : VaultState.Parked,
    accountHash: record.accountHash ?? "",
    vaultObsolete: record.id !== activeId && obsolete.has(record.id),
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

function std(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
}

function percentile(histogram: readonly number[], total: number, fraction: number): number {
  if (total === 0) return FULL;
  let seen = 0;
  for (let bin = 0; bin < histogram.length; bin += 1) {
    seen += histogram[bin] ?? 0;
    if (seen / total >= fraction) return bin;
  }
  return FULL;
}

/** Runs one scenario with one algorithm and returns the metrics. */
export function runSimulation(
  scenario: ScenarioSpec,
  algorithm: BuiltAlgorithm,
  options: RunOptions = {},
): SimulationMetrics {
  const started = performance.now();
  const minutes = scenario.days * MINUTES_PER_DAY;
  const demand = buildDemand(scenario);
  const failures = buildMeasureFailures(scenario);
  const expiries = buildLoginExpiries(scenario);
  const initial = initialStates(scenario);
  const records = scenario.accounts.map(recordOf);
  const accounts: Account[] = scenario.accounts.map((spec) => {
    const start = initial.get(spec.id);
    return {
      id: spec.id,
      size: spec.size,
      wpf: spec.weekPerFivePoint,
      five: 0,
      fiveResetAt: null,
      week: start?.weekUsed ?? 0,
      weekResetAt: start?.weekResetMinute ?? MINUTES_PER_WEEK,
      full: false,
      fiveSeries: new Float32Array(minutes),
      weekSeries: new Float32Array(minutes),
      fiveResetSeries: new Float64Array(minutes),
      weekResetSeries: new Float64Array(minutes),
      consumedUnits: 0,
      fullWeeks: 0,
      leftoverSum: 0,
    };
  });
  const byId = new Map(accounts.map((account) => [account.id, account]));
  const histories = new Map<string, UsageSample[]>(accounts.map((account) => [account.id, []]));
  const lastMeasured = new Map<string, number>();
  const latest = new Map<string, UsageSample>();

  let slot = accounts[0]?.id ?? "";
  let lastSwapAt: number | null = null;
  let nextCheck = 0;
  let limitHit = false;
  let unmeasuredRounds = 0;
  let pendingOverhead = 0;
  let swaps = 0;
  let decisions = 0;
  let blockEvents = 0;
  let stalledMinutes = 0;
  let fiveFullMinutes = 0;
  let weekFullMinutes = 0;
  let anyFullMinutes = 0;
  let demandUnits = 0;
  let servedUnits = 0;
  let unservedUnits = 0;
  let overheadUnits = 0;
  let weekWastedUnits = 0;
  let weekSpreadSum = 0;
  let worstSpreadSum = 0;
  let minHeadroomSum = 0;
  let slotHeadroomSum = 0;
  let busyMinutes = 0;
  let minSlotHeadroom = FULL;
  const histogram = new Array<number>(FULL + 1).fill(0);
  const trace: TracePoint[] = [];

  const sampleAt = (account: Account, minute: number): UsageSample => {
    const index = Math.max(0, minute - scenario.faults.measureDelayMinutes);
    const five = account.fiveSeries[index] ?? 0;
    const week = account.weekSeries[index] ?? 0;
    const fiveReset = account.fiveResetSeries[index] ?? -1;
    const weekReset = account.weekResetSeries[index] ?? -1;
    return {
      accountId: account.id,
      measuredAt: iso(minute),
      source: "fixture",
      fiveHourPercent: Math.floor(five + FULL_EPSILON),
      fiveHourResetsAt: fiveReset < 0 ? null : iso(fiveReset),
      weeklyPercent: Math.floor(week + FULL_EPSILON),
      weeklyResetsAt: iso(weekReset),
      blocked: five >= FULL - FULL_EPSILON || week >= FULL - FULL_EPSILON,
    };
  };
  const remember = (sample: UsageSample, minute: number): void => {
    latest.set(sample.accountId, sample);
    lastMeasured.set(sample.accountId, minute);
    const list = histories.get(sample.accountId);
    if (list === undefined) return;
    list.push(sample);
    const cutoff = EPOCH_MS + (minute - HISTORY_MINUTES) * MS_PER_MINUTE;
    while (
      list.length > HISTORY_LIMIT ||
      (list[0] !== undefined && Date.parse(list[0].measuredAt) < cutoff)
    ) {
      list.shift();
    }
  };

  for (let minute = 0; minute < minutes; minute += 1) {
    // 1. Windows that renew.
    for (const account of accounts) {
      if (account.fiveResetAt !== null && minute >= account.fiveResetAt) {
        account.five = 0;
        account.fiveResetAt = null;
      }
      if (minute >= account.weekResetAt) {
        // Only a week that started inside the run counts as capacity that expired unused.
        if (account.weekResetAt >= MINUTES_PER_WEEK) {
          const left = FULL - account.week;
          account.fullWeeks += 1;
          account.leftoverSum += left;
          weekWastedUnits += (left / account.wpf) * account.size;
        }
        account.week = 0;
        account.weekResetAt += MINUTES_PER_WEEK;
      }
    }
    // 2. Work: all the demand goes to the account in the slot.
    const active = byId.get(slot);
    const want = demand[minute] ?? 0;
    if (active !== undefined) {
      const expired = isExpiredAt(expiries.get(active.id), minute);
      const room = expired
        ? 0
        : Math.min((FULL - active.five) * active.size, ((FULL - active.week) / active.wpf) * active.size);
      const roomLeft = room < BLOCKED_ROOM_UNITS ? 0 : room;
      const overheadUsed = Math.min(pendingOverhead, roomLeft);
      const demandUsed = Math.min(want, roomLeft - overheadUsed);
      pendingOverhead = 0;
      const used = overheadUsed + demandUsed;
      demandUnits += want;
      servedUnits += demandUsed;
      overheadUnits += overheadUsed;
      unservedUnits += want - demandUsed;
      if (want > 0 && demandUsed < want * 0.999) stalledMinutes += 1;
      if (used > 0) {
        if (active.fiveResetAt === null) active.fiveResetAt = minute + FIVE_HOUR_MINUTES;
        active.five = Math.min(FULL, active.five + used / active.size);
        active.week = Math.min(FULL, active.week + (used / active.size) * active.wpf);
        active.consumedUnits += used;
      }
    }
    // 3. State of the minute: full windows, events, headroom, spread.
    let anyFive = false;
    let anyWeek = false;
    let minHeadroom = FULL;
    const weeks: number[] = [];
    const worsts: number[] = [];
    for (const account of accounts) {
      const fiveFull = account.five >= FULL - FULL_EPSILON;
      const weekFull = account.week >= FULL - FULL_EPSILON;
      if (fiveFull) anyFive = true;
      if (weekFull) anyWeek = true;
      const fullNow = fiveFull || weekFull;
      if (fullNow && !account.full) {
        blockEvents += 1;
        if (account.id === slot) limitHit = true;
      }
      account.full = fullNow;
      account.fiveSeries[minute] = account.five;
      account.weekSeries[minute] = account.week;
      account.fiveResetSeries[minute] = account.fiveResetAt ?? -1;
      account.weekResetSeries[minute] = account.weekResetAt;
      const worst = Math.max(account.five, account.week);
      minHeadroom = Math.min(minHeadroom, FULL - worst);
      weeks.push(account.week);
      worsts.push(worst);
    }
    if (anyFive) fiveFullMinutes += 1;
    if (anyWeek) weekFullMinutes += 1;
    if (anyFive || anyWeek) anyFullMinutes += 1;
    weekSpreadSum += std(weeks);
    worstSpreadSum += std(worsts);
    minHeadroomSum += minHeadroom;
    if (want > 0 && active !== undefined) {
      const headroom = FULL - Math.max(active.five, active.week);
      busyMinutes += 1;
      slotHeadroomSum += headroom;
      minSlotHeadroom = Math.min(minSlotHeadroom, headroom);
      histogram[Math.min(FULL, Math.floor(headroom))] =
        (histogram[Math.min(FULL, Math.floor(headroom))] ?? 0) + 1;
    }
    if (
      options.trace !== undefined &&
      minute >= options.trace.fromMinute &&
      minute <= options.trace.toMinute &&
      (minute - options.trace.fromMinute) % options.trace.everyMinutes === 0
    ) {
      trace.push({
        minute,
        slot,
        five: Object.fromEntries(accounts.map((account) => [account.id, Math.round(account.five * 10) / 10])),
        week: Object.fromEntries(accounts.map((account) => [account.id, Math.round(account.week * 10) / 10])),
      });
    }
    // 4. The job: on its schedule (or when a limit was just hit) it reads the accounts and decides.
    if (minute >= nextCheck || limitHit) {
      decisions += 1;
      const activeAccount = byId.get(slot);
      const activeExpired = isExpiredAt(expiries.get(slot), minute);
      const activeFails = activeExpired || (failures[minute] ?? 1) < scenario.faults.measureFailChance;
      if (activeAccount !== undefined && !activeFails) {
        remember(sampleAt(activeAccount, minute), minute);
        unmeasuredRounds = 0;
      } else {
        latest.delete(slot);
        unmeasuredRounds += 1;
      }
      for (const account of accounts) {
        if (account.id === slot) continue;
        const expired = isExpiredAt(expiries.get(account.id), minute);
        const age = minute - (lastMeasured.get(account.id) ?? -Infinity);
        if (!expired && age >= INACTIVE_REFRESH_MINUTES) remember(sampleAt(account, minute), minute);
      }
      const obsolete = new Set(
        accounts.filter((account) => isExpiredAt(expiries.get(account.id), minute)).map((a) => a.id),
      );
      const now = new Date(EPOCH_MS + minute * MS_PER_MINUTE);
      const decision: UnattendedDecision = algorithm.decide({
        config: algorithm.config,
        views: buildAccountViews(records, stateOf(records, slot, obsolete)),
        activeAccountId: slot,
        usage: new Map(latest),
        policy: PROPOSED_POLICY,
        reservations: [],
        now,
        userHome: HOME,
        folders: [],
        foldersUnknown: false,
        timeZone: "UTC",
        lastSwapAt: lastSwapAt === null ? null : new Date(EPOCH_MS + lastSwapAt * MS_PER_MINUTE),
        history: histories,
        limitHit,
        unmeasuredRounds,
      });
      limitHit = false;
      let committed = false;
      if (decision.action === UnattendedAction.Swap && decision.to !== null && decision.to !== slot) {
        slot = decision.to;
        lastSwapAt = minute;
        swaps += 1;
        pendingOverhead += scenario.swapOverheadUnits;
        committed = true;
        // The new slot account is read fresh at the next step.
        latest.delete(slot);
      }
      const seconds = committed
        ? algorithm.config.checkMinSeconds
        : checkIntervalAfter(decision, algorithm.config, now).seconds;
      nextCheck = minute + Math.max(1, Math.ceil((seconds * 1000 - CHECK_SLACK_MS) / MS_PER_MINUTE));
    }
  }

  const capacity = accounts.reduce(
    (sum, account) => sum + (FULL / account.wpf) * account.size * (minutes / MINUTES_PER_WEEK),
    0,
  );
  const consumed = accounts.reduce((sum, account) => sum + account.consumedUnits, 0);
  const fullWeeks = accounts.reduce((sum, account) => sum + account.fullWeeks, 0);
  const leftover = accounts.reduce((sum, account) => sum + account.leftoverSum, 0);
  const shares = accounts.map(
    (account) => account.consumedUnits / ((FULL / account.wpf) * account.size * (minutes / MINUTES_PER_WEEK)),
  );
  return {
    scenario: scenario.name,
    algorithm: algorithm.spec.name,
    seed: scenario.seed,
    days: scenario.days,
    fiveHourFullMinutes: fiveFullMinutes,
    weekFullMinutes,
    anyFullMinutes,
    blockEvents,
    stalledMinutes,
    demandUnits,
    servedUnits,
    unservedUnits,
    unservedShare: demandUnits === 0 ? 0 : unservedUnits / demandUnits,
    overheadUnits,
    weekLeftoverPercent: fullWeeks === 0 ? 0 : leftover / fullWeeks,
    weekWastedUnits,
    utilization: capacity === 0 ? 0 : consumed / capacity,
    weekSpread: weekSpreadSum / minutes,
    worstSpread: worstSpreadSum / minutes,
    consumptionSpread: std(shares),
    swaps,
    swapsPerDay: swaps / scenario.days,
    meanSlotHeadroom: busyMinutes === 0 ? FULL : slotHeadroomSum / busyMinutes,
    p05SlotHeadroom: percentile(histogram, busyMinutes, 0.05),
    minSlotHeadroom: busyMinutes === 0 ? FULL : minSlotHeadroom,
    meanMinHeadroom: minHeadroomSum / minutes,
    decisions,
    wallMs: performance.now() - started,
    ...(options.trace === undefined ? {} : { trace }),
  };
}
