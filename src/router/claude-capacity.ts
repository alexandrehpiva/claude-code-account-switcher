import { join } from "node:path";
import type { AutoConfig } from "../auto/auto-config.js";
import { AutoConfigStore, defaultAutoConfig, withEnvOverrides } from "../auto/auto-config.js";
import type { CommandRunner } from "../auto/command-runner.js";
import { chooseDecider } from "../auto/mode-decider.js";
import { readAutoModes } from "../auto/modes-store.js";
import { discoverOpenFolders } from "../auto/open-folders.js";
import { decideWithPriority } from "../auto/priority-decision.js";
import { isGuardPaused, priorityStoreOf } from "../auto/priority-run.js";
import { UnattendedAction, UnattendedReason, WorstWindow } from "../auto/unattended-decision.js";
import type { CcaPaths } from "../core/paths.js";
import type { PlatformName } from "../core/platform.js";
import type { AccountId, ClockPort, UsageSample } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import { UsageCache } from "../meter/usage-cache.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationStore } from "../registry/reservations.js";
import type { PlanLimitSignal } from "./plan-limit.js";
import { PlanWindow } from "./plan-limit.js";

const FULL_PERCENT = 100;
/** The usage cache is read with no age limit: auto-swap is what refreshes it; the router only reads. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER;

/** The plan limit Anthropic just reported for the account that sent the request. Lives only in the router memory. */
export interface BlockObservation {
  readonly accountId: AccountId;
  readonly observedAt: Date;
  readonly signal: PlanLimitSignal;
}

export interface CapacityVerdict {
  /** `cca` cannot decide (no active account in the vault, or unreadable state). It never counts as "no headroom". */
  readonly decided: boolean;
  /** The active account of the slot is blocked by a usage limit (measured or just observed). */
  readonly activeBlocked: boolean;
  /** No other Claude account has allowed headroom (`wait`/`no-candidate` result of auto-swap). */
  readonly noSlack: boolean;
  readonly activeAccountId: AccountId | null;
  /** When the first account comes back below the threshold; null = unknown. */
  readonly comebackAt: Date | null;
  /** Short code of what auto-swap would decide. */
  readonly basis: string;
}

export interface ClaudeCapacity {
  /** Active account of the slot according to the vault; null = the vault does not know (or unreadable state). */
  activeAccountId(): Promise<AccountId | null>;
  /** Re-applies the auto-swap decision over the state on disk (plus the observation, while it still holds). */
  assess(observation: BlockObservation | null): Promise<CapacityVerdict>;
}

export interface ClaudeCapacityDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** `ps`/`lsof` for the folders of open sessions (the folder policy applies to the candidate). */
  readonly commands: CommandRunner;
  /** Default: macOS. */
  readonly platform?: PlatformName;
  /** Environment overrides of auto.json (CCA_AUTO_BURN_EXPIRING); absent = none. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const UNDECIDED: CapacityVerdict = {
  decided: false,
  activeBlocked: false,
  noSlack: false,
  activeAccountId: null,
  comebackAt: null,
  basis: "undecided",
};

/**
 * Reads the state `cca` already keeps (`accounts.json`, `swap-state.json`, `usage-cache.json`, policy, reservations,
 * `auto.json`) and re-applies `decideUnattended`: the rule of "is there an account with headroom?" is the one of
 * auto-swap, not a copy. Read-only: it never measures, never swaps, never writes. Unreadable state = undecided (the
 * router passes the response through).
 */
export class ClaudeCapacityJudge implements ClaudeCapacity {
  constructor(private readonly deps: ClaudeCapacityDeps) {}

  async activeAccountId(): Promise<AccountId | null> {
    try {
      return (await new AccountSource(this.deps.paths).load()).state.activeAccountId;
    } catch {
      return null;
    }
  }

  async assess(observation: BlockObservation | null): Promise<CapacityVerdict> {
    try {
      return await this.evaluate(observation);
    } catch {
      return UNDECIDED;
    }
  }

  private async evaluate(observation: BlockObservation | null): Promise<CapacityVerdict> {
    const { paths, clock, commands } = this.deps;
    const now = clock.now();
    const snapshot = await new AccountSource(paths).load();
    const activeId = snapshot.state.activeAccountId;
    if (activeId === null) return UNDECIDED;

    const usage = new Map<AccountId, UsageSample>(
      await new UsageCache(join(paths.home, "usage-cache.json"), clock, ANY_AGE_MS).fresh(),
    );
    if (observation !== null && observation.accountId === activeId) {
      const overlay = overlayOf(observation, usage.get(activeId), now);
      if (overlay !== null) usage.set(activeId, overlay);
    }

    const config = withEnvOverrides(await loadAutoConfig(paths), this.deps.env ?? {});
    const open = await discoverOpenFolders(commands, this.deps.platform);
    const { policy } = await new PolicyStore(paths.policyFile).load();
    const modes = (await readAutoModes(paths)).modes;
    const input = {
      // The switch "use the week that is about to expire" lives in auto-modes.json; an unusable file reads as on.
      config: { ...config, weekExpiryEnabled: modes.weekExpiryEnabled },
      views: snapshot.views,
      activeAccountId: activeId,
      usage,
      policy,
      reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
      now,
      userHome: paths.userHome,
      folders: open.folders,
      foldersUnknown: open.unknown,
      lastSwapAt: null,
      excludedAccounts: modes.excludedAccounts,
    };
    // A priority in force changes what "is there room elsewhere?" means: the same decision the run applies.
    const { decision } = decideWithPriority({
      input,
      base: chooseDecider(modes, this.deps.env ?? {}).decide(input),
      priority: (await priorityStoreOf(paths).load()).priority,
      guardPaused: await isGuardPaused(paths),
    });
    return {
      decided: decision.reason !== UnattendedReason.NoActiveAccount,
      activeBlocked: decision.fromWorst?.window === WorstWindow.Blocked,
      noSlack: decision.action === UnattendedAction.Wait && decision.reason === UnattendedReason.NoCandidate,
      activeAccountId: activeId,
      comebackAt: decision.comebackAt,
      basis: `${decision.action}/${decision.reason}`,
    };
  }
}

async function loadAutoConfig(paths: CcaPaths): Promise<AutoConfig> {
  try {
    return (await new AutoConfigStore(paths.autoConfigFile).load()) ?? defaultAutoConfig();
  } catch {
    return defaultAutoConfig();
  }
}

/**
 * "Blocked" sample for the account that sent the request, built from the plan-limit 429 that just arrived. It only
 * holds while (a) the window has not reset and (b) `cca` has not measured the account after the observation (a newer
 * measurement wins).
 */
function overlayOf(
  observation: BlockObservation,
  measured: UsageSample | undefined,
  now: Date,
): UsageSample | null {
  const { signal, observedAt } = observation;
  if (signal.resetsAt !== null && signal.resetsAt.getTime() <= now.getTime()) return null;
  if (measured !== undefined && Date.parse(measured.measuredAt) > observedAt.getTime()) return null;
  const resetsAt = signal.resetsAt?.toISOString() ?? null;
  const fiveHour = signal.window === PlanWindow.FiveHour;
  return {
    accountId: observation.accountId,
    measuredAt: observedAt.toISOString(),
    source: "rate-limit-header",
    fiveHourPercent: fiveHour ? FULL_PERCENT : (measured?.fiveHourPercent ?? null),
    fiveHourResetsAt: fiveHour ? resetsAt : (measured?.fiveHourResetsAt ?? null),
    weeklyPercent: fiveHour ? (measured?.weeklyPercent ?? null) : FULL_PERCENT,
    weeklyResetsAt: fiveHour ? (measured?.weeklyResetsAt ?? null) : resetsAt,
    blocked: true,
  };
}
