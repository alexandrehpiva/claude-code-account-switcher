import type { AutoConfig } from "./auto-config.js";
import { AutoMode, autoModeFromEnv } from "./balance-decision.js";
import { type LastDecision, lastDecisionOf } from "./decisions-reader.js";

/** `mode` of `cca auto status`. Only `default` and `balance` exist today; the others come with their own features. */
export const StatusMode = { Default: "default", Balance: "balance" } as const;
export type StatusMode = (typeof StatusMode)[keyof typeof StatusMode];

/** The week that is about to expire, as `auto status` shows it. */
export interface WeekExpiryStatus {
  readonly enabled: boolean;
  readonly harvestWeekHours: number;
  readonly nearResetWeekHours: number;
}

/** A thing the owner should know (`code`, `at`, `message`). None is raised yet. */
export interface StatusNotice {
  readonly code: string;
  readonly at: string;
  readonly message: string;
}

/** The fields `auto status --json` gained with the feature `auto-explain` (docs/APP-PROTOCOL.md). */
export interface StatusExtras {
  readonly mode: StatusMode;
  readonly lastDecision: LastDecision | null;
  readonly weekExpiry: WeekExpiryStatus;
  readonly priority: null;
  readonly notices: readonly StatusNotice[];
}

/**
 * The week-expiry part of the status. Kept apart on purpose: today it reads the raw values of the configuration and
 * the switch is always on; the feature that normalises the windows and adds the switch changes only this function.
 */
export function weekExpiryOf(config: AutoConfig): WeekExpiryStatus {
  return {
    enabled: true,
    harvestWeekHours: config.harvestWeekHours,
    nearResetWeekHours: config.nearResetWeekHours,
  };
}

/** The mode of the base decision: `balance` when `CCA_AUTO_MODE` asks for it, else `default`. */
export function modeOf(env: Readonly<Record<string, string | undefined>>): StatusMode {
  return autoModeFromEnv(env) === AutoMode.Balance ? StatusMode.Balance : StatusMode.Default;
}

export async function statusExtras(input: {
  readonly eventsFile: string;
  readonly config: AutoConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<StatusExtras> {
  return {
    mode: modeOf(input.env),
    lastDecision: await lastDecisionOf(input.eventsFile),
    weekExpiry: weekExpiryOf(input.config),
    priority: null,
    notices: [],
  };
}
