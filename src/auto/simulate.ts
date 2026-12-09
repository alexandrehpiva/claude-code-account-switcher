import { join } from "node:path";
import { z } from "zod";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, Reservation, UsageSample } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import type { AccountView } from "../integration/slot-model.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { formatInstantPt } from "../meter/time.js";
import { UsageCache } from "../meter/usage-cache.js";
import { PolicyStore } from "../policy/policy-store.js";
import { readJsonIfExists } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig } from "./auto-config.js";
import { AutoStateStore } from "./auto-state.js";
import type { CommandRunner } from "./command-runner.js";
import { labelOf } from "./messages.js";
import { discoverOpenFolders } from "./open-folders.js";
import {
  DestinationTier,
  decideUnattended,
  type ExitPlan,
  type UnattendedDecision,
  WorstWindow,
} from "./unattended-decision.js";
import { lastSwapOf } from "./unattended-run.js";
import { UsageHistoryStore } from "./usage-history.js";

/** The usage cache is read with no age limit: the simulation shows what the job last measured, with its age. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER;
const USAGE_CACHE_FILE = "usage-cache.json";
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const UNKNOWN = "unknown";

export interface SimulationContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** `ps`/`lsof`, read-only. */
  readonly commands: CommandRunner;
  readonly timeZone: string;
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
  const config: AutoConfig = stored ?? defaultAutoConfig();
  const snapshot = await new AccountSource(paths).load();
  const usage = new Map<AccountId, UsageSample>(
    await new UsageCache(join(paths.home, USAGE_CACHE_FILE), clock, ANY_AGE_MS).fresh(),
  );
  const open = await discoverOpenFolders(commands);
  const { policy } = await new PolicyStore(paths.policyFile).load();
  const state = await new AutoStateStore(paths.autoStateFile).load();
  const decision = decideUnattended({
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
  });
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
  };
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
  const reset = plan.resetAt === null ? UNKNOWN : formatInstantPt(plan.resetAt, timeZone);
  const projection =
    plan.projectedPercent === null
      ? "no history to project from"
      : `${Math.round(plan.projectedPercent)}% at the horizon`;
  return [
    `Exit plan: the window holding the active account is ${WINDOW_LABEL[plan.limitingWindow]}; resets at ${reset} (${plan.nearReset ? "near" : "far"}).`,
    `  Leaves at ${Math.round(plan.exitAtPercent)}%. Projection: ${projection}.`,
  ];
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
      const expires =
        entry.slackExpiresAt === null ? UNKNOWN : formatInstantPt(entry.slackExpiresAt, timeZone);
      lines.push(
        `  ${index + 1}. ${accountText(views, entry.accountId)} [${entry.class}]: ${TIER_LABEL[entry.tier]}; worst window ${WINDOW_LABEL[entry.worst.window]} ${Math.round(entry.worst.percent)}%; headroom ${Math.round(entry.slackPercent)}%; expires at ${expires}.`,
      );
    }
  }
  for (const entry of decision.excluded) {
    lines.push(`Excluded: ${accountText(views, entry.accountId)}. ${entry.reason}`);
  }
  lines.push(
    `Age of the measurements: ${simulation.measurements.map((age) => `${accountText(views, age.accountId)} ${ageText(age)}`).join("; ") || "no measurable account"}.`,
  );
  return lines;
}
