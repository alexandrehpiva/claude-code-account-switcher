import { join } from "node:path";
import { z } from "zod";
import { Origin } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { PlatformName } from "../core/platform.js";
import type { AccountId, ClockPort, Reservation, UsageSample } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import { EventLog } from "../integration/events.js";
import type { AccountView } from "../integration/slot-model.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { formatInstant } from "../meter/time.js";
import { UsageCache } from "../meter/usage-cache.js";
import { PolicyStore } from "../policy/policy-store.js";
import { readJsonIfExists } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig, withEnvOverrides } from "./auto-config.js";
import { AutoStateStore } from "./auto-state.js";
import { describeRunwayMinutes, LoadSource, type RunwayEstimate } from "./capacity.js";
import type { CommandRunner } from "./command-runner.js";
import { manualSwapRespect } from "./manual-swap.js";
import { labelOf } from "./messages.js";
import { chooseDecider } from "./mode-decider.js";
import { type AutoModes, readAutoModes } from "./modes-store.js";
import { applyObservedRejections } from "./observed-rejection.js";
import { discoverOpenFolders } from "./open-folders.js";
import { evaluatePriority, priorityStoreOf } from "./priority-run.js";
import { type PriorityStatus, statusOf } from "./priority-status.js";
import { runScenario, type ScenarioName, type ScenarioRun } from "./scenarios.js";
import type { SwapOutcomeFn, TimelineStep } from "./timeline.js";
import {
  DestinationTier,
  type ExitPlan,
  type UnattendedDecision,
  WorstWindow,
} from "./unattended-decision.js";
import { lastSwapOf } from "./unattended-run.js";
import { UsageHistoryStore } from "./usage-history.js";
import type { WeekExpiryFlag } from "./week-expiry.js";

/** The usage cache is read with no age limit: the simulation shows what the job last measured, with its age. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER;
const USAGE_CACHE_FILE = "usage-cache.json";
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const UNKNOWN = "unknown";
const identity = (config: AutoConfig): AutoConfig => config;

export interface SimulationContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** `ps`/`lsof`, read-only. */
  readonly commands: CommandRunner;
  readonly timeZone: string;
  /** Environment overrides of auto.json (CCA_AUTO_BURN_EXPIRING); absent = none. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Default: macOS. */
  readonly platform?: PlatformName;
  /** Applies values in memory over the configuration read from disk (`--with`); nothing is written. */
  readonly configure?: (config: AutoConfig) => AutoConfig;
  /** The same for the values kept in `auto-modes.json` (the week switch...); nothing is written. */
  readonly configureModes?: (modes: AutoModes) => AutoModes;
}

/** Age of an account's latest measurement (the one the decision used). */
export interface MeasurementAge {
  readonly accountId: AccountId;
  readonly measuredAt: string | null;
  readonly ageMinutes: number | null;
}

export interface Simulation {
  readonly version: 1;
  /** Always true: nothing was swapped, measured or written. */
  readonly simulated: true;
  readonly at: string;
  /** false = there is no auto.json; the default parameters applied. */
  readonly configFound: boolean;
  readonly decision: UnattendedDecision;
  readonly measurements: readonly MeasurementAge[];
  readonly views: readonly AccountView[];
  /** The priority in force, read-only; absent when none runs. */
  readonly priority?: PriorityStatus;
}

const reservationsFileSchema = z.strictObject({
  version: z.literal(1),
  reservations: z.array(
    z.strictObject({
      accountId: z.string().min(1),
      holder: z.string().min(1),
      reason: z.string(),
      expiresAt: z.iso.datetime({ offset: true }),
    }),
  ),
});

/**
 * Current reservations, read-only. `ReservationStore.list` would drop the expired ones from the file (and creates a
 * lock), so the simulation reads the file on its own and only discards the expired ones in memory.
 */
async function readReservations(file: string, now: Date): Promise<Reservation[]> {
  let raw: unknown;
  try {
    raw = await readJsonIfExists(file);
  } catch {
    throw new UserFacingError("reservations.json is not valid JSON. I did not touch it.");
  }
  if (raw === undefined) return [];
  const parsed = reservationsFileSchema.safeParse(raw);
  if (!parsed.success)
    throw new UserFacingError("reservations.json has an unexpected format. I did not touch it.");
  return parsed.data.reservations.filter((entry) => Date.parse(entry.expiresAt) > now.getTime());
}

/**
 * Runs `decideUnattended` over the current state on disk and returns what it would do now. Read-only: it does not
 * measure (nor call `claude`), does not sync with the slot, and writes no event, history, state or cache.
 */
export async function simulateUnattended(context: SimulationContext): Promise<Simulation> {
  const { paths, clock, commands, timeZone } = context;
  const now = clock.now();
  const stored = await new AutoConfigStore(paths.autoConfigFile).load();
  const modes = await modesOf(context);
  const config: AutoConfig & WeekExpiryFlag = {
    ...withEnvOverrides((context.configure ?? identity)(stored ?? defaultAutoConfig()), context.env ?? {}),
    weekExpiryEnabled: modes.weekExpiryEnabled,
  };
  const snapshot = await new AccountSource(paths).load();
  const state = await new AutoStateStore(paths.autoStateFile).load();
  const usage = applyObservedRejections(
    new Map<AccountId, UsageSample>(
      await new UsageCache(join(paths.home, USAGE_CACHE_FILE), clock, ANY_AGE_MS).fresh(),
    ),
    state.observedRejections,
    now,
  );
  const open = await discoverOpenFolders(commands, context.platform);
  const { policy } = await new PolicyStore(paths.policyFile).load();
  const input = {
    config,
    views: snapshot.views,
    activeAccountId: snapshot.state.activeAccountId,
    usage,
    policy,
    reservations: await readReservations(paths.reservationsFile, now),
    now,
    userHome: paths.userHome,
    folders: open.folders,
    foldersUnknown: open.unknown,
    lastSwapAt: lastSwapOf(state.lastSwapAt, snapshot.state.lastSwap?.finishedAt ?? null),
    timeZone,
    history: await new UsageHistoryStore(paths.usageHistoryFile).load(),
    harvest: state.harvest,
    manualSwap: await manualSwapRespect(paths, clock, modes.respectManualMinutes),
    excludedAccounts: modes.excludedAccounts,
  };
  // A priority in force sits over the rule, as in the monitor; read-only here (`apply: false` writes nothing).
  const evaluation = await evaluatePriority(
    {
      paths,
      clock,
      events: new EventLog(paths.eventsFile),
      apply: false,
      origin: Origin.ManualAuto,
      log: () => undefined,
    },
    input,
    chooseDecider(modes, context.env ?? {}).decide(input),
  );
  const decision = evaluation.decision;
  const priorityStore = priorityStoreOf(paths);
  const { priority } = await priorityStore.load();
  const measurements = snapshot.views.filter(isAnthropicMeasurable).map((view): MeasurementAge => {
    const sample = usage.get(view.account.id);
    return {
      accountId: view.account.id,
      measuredAt: sample?.measuredAt ?? null,
      ageMinutes:
        sample === undefined
          ? null
          : Math.max(0, Math.round((now.getTime() - Date.parse(sample.measuredAt)) / MS_PER_MINUTE)),
    };
  });
  return {
    version: 1,
    simulated: true,
    at: now.toISOString(),
    configFound: stored !== null,
    decision,
    measurements,
    views: snapshot.views,
    ...(priority === null
      ? {}
      : {
          priority: statusOf({
            priority,
            lastEnd: await priorityStore.lastEnd(),
            views: snapshot.views,
            now,
            expiringElsewhere: evaluation.outcome?.expiringElsewhere ?? null,
          }),
        }),
  };
}

/** `auto-modes.json` as the simulation sees it: what is saved, with the `--with` values applied in memory. */
async function modesOf(context: Pick<SimulationContext, "paths" | "configureModes">): Promise<AutoModes> {
  const saved = (await readAutoModes(context.paths)).modes;
  return context.configureModes === undefined ? saved : context.configureModes(saved);
}

/** Stable JSON output: without the views (which carry the account registry); only the decision and the age of the measurements. */
export function simulationJson(simulation: Simulation): object {
  return {
    version: simulation.version,
    simulated: simulation.simulated,
    at: simulation.at,
    configFound: simulation.configFound,
    decision: simulation.decision,
    measurements: simulation.measurements,
    ...(simulation.priority === undefined ? {} : { priority: simulation.priority }),
  };
}

const WINDOW_LABEL: Record<WorstWindow, string> = {
  [WorstWindow.Blocked]: "blocked by a usage limit",
  [WorstWindow.FiveHour]: "5 h window",
  [WorstWindow.Week]: "week",
};

const TIER_LABEL: Record<DestinationTier, string> = {
  [DestinationTier.Harvest]: "harvest (leftover of a week that resets soon)",
  [DestinationTier.BelowThreshold]: "below the threshold",
  [DestinationTier.AboveThreshold]: "above the threshold",
};

function accountText(views: readonly AccountView[], accountId: AccountId): string {
  const label = labelOf(views, accountId);
  return label === accountId ? accountId : `${label} (${accountId})`;
}

function planLines(plan: ExitPlan, timeZone: string): string[] {
  const reset = plan.resetAt === null ? UNKNOWN : formatInstant(plan.resetAt, timeZone);
  const projection =
    plan.projectedPercent === null
      ? "no history to project from"
      : `${Math.round(plan.projectedPercent)}% at the horizon`;
  return [
    `Exit plan: the window holding the active account is ${WINDOW_LABEL[plan.limitingWindow]}; resets at ${reset} (${plan.nearReset ? "near" : "far"}).`,
    `  Leaves at ${Math.round(plan.exitAtPercent)}%. Projection: ${projection}.`,
  ];
}

/** "; runway about 12 min under the current load (ratio 0.2, plan-prior)"; empty when there is no load estimate. */
function runwayClause(runway: RunwayEstimate | null | undefined): string {
  if (runway === null || runway === undefined) return "";
  const lasts = runway.minutes === null ? "not expected to run out" : describeRunwayMinutes(runway.minutes);
  const load =
    runway.loadSource === LoadSource.Measured
      ? "under the current load"
      : `at an estimated load (${runway.loadSource}, ${round2(runway.loadPerMinute)} points per minute)`;
  return `; runway ${lasts} ${load} (size ratio ${round2(runway.ratio)}, ${runway.source})`;
}

function ageText(age: MeasurementAge): string {
  if (age.ageMinutes === null) return "no measurement";
  if (age.ageMinutes < MINUTES_PER_HOUR) return `${age.ageMinutes} min`;
  return `${Math.floor(age.ageMinutes / MINUTES_PER_HOUR)} h ${age.ageMinutes % MINUTES_PER_HOUR} min`;
}

/** Text for the user: action and reason, sentence, plan, ranking, excluded accounts and the age of the measurements. */
export function formatSimulation(simulation: Simulation, timeZone: string): string[] {
  const { decision, views } = simulation;
  const lines = [
    "Simulation: nothing was swapped.",
    simulation.configFound
      ? "Parameters: the ones from auto.json."
      : "Parameters: the defaults (there is no auto.json).",
    `Action: ${decision.action}. Reason: ${decision.reason}.`,
    decision.message,
  ];
  if (decision.plan !== null) lines.push(...planLines(decision.plan, timeZone));
  if (decision.ranking.length === 0) {
    lines.push("Destination ranking: no candidate evaluated.");
  } else {
    lines.push("Destination ranking (in order of preference):");
    for (const [index, entry] of decision.ranking.entries()) {
      const expires = entry.slackExpiresAt === null ? UNKNOWN : formatInstant(entry.slackExpiresAt, timeZone);
      lines.push(
        `  ${index + 1}. ${accountText(views, entry.accountId)} [${entry.class}]: ${TIER_LABEL[entry.tier]}; worst window ${WINDOW_LABEL[entry.worst.window]} ${Math.round(entry.worst.percent)}%; headroom ${Math.round(entry.slackPercent)}%; expires at ${expires}${runwayClause(entry.runway)}.`,
      );
    }
  }
  for (const entry of decision.excluded) {
    lines.push(`Excluded: ${accountText(views, entry.accountId)}. ${entry.reason}`);
  }
  const running = simulation.priority?.priority;
  if (running !== undefined && running !== null) {
    lines.push(
      `A priority is running: ${running.label}, ${running.phase}, ends at ${formatInstant(running.until, timeZone)}.`,
    );
  }
  lines.push(
    `Age of the measurements: ${simulation.measurements.map((age) => `${accountText(views, age.accountId)} ${ageText(age)}`).join("; ") || "no measurable account"}.`,
  );
  return lines;
}

export interface ScenarioSimulation {
  readonly version: 1;
  readonly simulated: true;
  /** false = there is no auto.json; the default parameters applied. */
  readonly configFound: boolean;
  readonly run: ScenarioRun;
}

/** Runs a synthetic scenario with the parameters of `auto.json` (or the defaults). Touches nothing but a read of auto.json. */
export async function simulateScenario(
  context: Pick<SimulationContext, "paths" | "clock" | "env" | "configure" | "configureModes">,
  name: ScenarioName,
  outcome?: SwapOutcomeFn,
): Promise<ScenarioSimulation> {
  const stored = await new AutoConfigStore(context.paths.autoConfigFile).load();
  const modes = await modesOf(context);
  const config: AutoConfig & WeekExpiryFlag = {
    ...withEnvOverrides((context.configure ?? identity)(stored ?? defaultAutoConfig()), context.env ?? {}),
    weekExpiryEnabled: modes.weekExpiryEnabled,
  };
  return {
    version: 1,
    simulated: true,
    configFound: stored !== null,
    run: runScenario(name, config, context.clock.now(), outcome),
  };
}

const ONE_DECIMAL = 10;
const TWO_DECIMALS = 100;
function round1(value: number): string {
  return String(Math.round(value * ONE_DECIMAL) / ONE_DECIMAL);
}
function round2(value: number): string {
  return String(Math.round(value * TWO_DECIMALS) / TWO_DECIMALS);
}

/** Text for the user: the synthetic measurements, the rates, the projection, the decision and the lead time. */
export function formatScenario(simulation: ScenarioSimulation, timeZone: string): string[] {
  const { run } = simulation;
  const { decision, projection } = run;
  if (run.timeline !== undefined) {
    return [
      "Simulation of a synthetic scenario: fictional accounts; nothing was measured, swapped or written.",
      simulation.configFound
        ? "Parameters: the ones from auto.json."
        : "Parameters: the defaults (there is no auto.json).",
      `Scenario ${run.scenario}: ${run.title}.`,
      ...run.timeline.steps.flatMap((step) => timelineStepLines(step)),
    ];
  }
  const lines = [
    "Simulation of a synthetic scenario: fictional accounts; nothing was measured, swapped or written.",
    simulation.configFound
      ? "Parameters: the ones from auto.json."
      : "Parameters: the defaults (there is no auto.json).",
    `Scenario ${run.scenario}: ${run.title}.`,
    `Now: ${formatInstant(new Date(run.now), timeZone)}.${run.lastSwapAt === null ? "" : ` Last swap: ${formatInstant(new Date(run.lastSwapAt), timeZone)}.`}`,
    `Measurements of ${run.activeAccountId}, 5 h window, oldest to newest: ${run.points.map((point) => `${round1(point.fiveHourPercent)}%`).join(", ")}.`,
  ];
  if (projection === null) {
    lines.push("Projection: not enough measurements to compute a rate.");
  } else {
    for (const window of projection.windows) {
      const rates = window.rates;
      const label = window.window === "five-hour" ? "5 h window" : "week";
      lines.push(
        `Rates of the ${label} (points per minute): short ${rates.short === null ? "-" : round2(rates.short)}, long ${rates.long === null ? "-" : round2(rates.long)}, peak ${rates.peak === null ? "-" : round2(rates.peak)}; pessimistic (largest, times the safety factor) ${rates.pessimistic === null ? "-" : round2(rates.pessimistic)}.`,
        `Projection of the ${label}: ${round1(window.percent)}% now, ${round1(window.projected)}% in ${round1(window.minutes)} min${window.endsAtReset ? " (its reset)" : ""}; ${window.minutesToLimit === null ? "not rising" : `100% in about ${round1(window.minutesToLimit)} min`}.`,
      );
    }
  }
  lines.push(`Action: ${decision.action}. Reason: ${decision.reason}.`, decision.message);
  if (decision.plan !== null) lines.push(...planLines(decision.plan, timeZone));
  const lead = decision.plan?.minutesToLimit ?? null;
  if (decision.action === "swap" && decision.to !== null) {
    lines.push(
      lead === null
        ? `The swap to ${decision.to} happens on this check.`
        : `The swap to ${decision.to} happens on this check, about ${round1(lead)} min before the account would reach 100% at the pessimistic rate.`,
    );
  }
  return lines;
}

function stepOutcome(step: TimelineStep): string {
  const { decision } = step;
  if (decision.action !== "swap") return `${decision.action} (${decision.reason})`;
  const committed = step.committed === true ? "committed" : "not committed";
  return `swap to ${decision.to ?? "?"} (${decision.reason}), ${committed}`;
}

function timelineStepLines(step: TimelineStep): string[] {
  const levels = Object.entries(step.percents)
    .map(([id, percent]) => `${id} ${round1(percent)}%${id === step.activeId ? " (active)" : ""}`)
    .join(", ");
  const next = step.nextCheckSeconds === undefined ? "" : ` Next check in ${step.nextCheckSeconds} s.`;
  const lines = [
    `t+${step.minute} min: ${levels}. ${stepOutcome(step)}.${next}`,
    `  ${step.decision.message}`,
  ];
  if (step.decision.rejected.length > 0 && step.decision.action === "swap") {
    lines.push(
      `  Rejected: ${step.decision.rejected.map((entry) => `${entry.accountId} (${entry.reason})`).join(", ")}.`,
    );
  }
  const ranking = step.decision.ranking.filter(
    (entry) => entry.runway !== undefined && entry.runway !== null,
  );
  if (ranking.length > 0) {
    const runways = ranking.map(
      (entry) =>
        `${entry.accountId} ${entry.runway?.minutes === null ? "not expected to run out" : describeRunwayMinutes(entry.runway?.minutes ?? 0)}`,
    );
    const estimated = ranking.some((entry) => entry.runway?.loadSource !== LoadSource.Measured);
    lines.push(
      `  Runway ${estimated ? "at the estimated load" : "under the current load"}: ${runways.join("; ")}.`,
    );
  }
  return lines;
}
