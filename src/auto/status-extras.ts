import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import type { AutoConfig } from "./auto-config.js";
import { type LastDecision, lastDecisionOf, readMigrationEvents } from "./decisions-reader.js";
import { weekWindowMigratedNotice } from "./migrations.js";
import { effectiveAutoMode } from "./mode-decider.js";
import { AutoMode, type AutoModes, readAutoModes } from "./modes-store.js";
import { type PriorityStatus, priorityStatus } from "./priority-status.js";
import {
  type WeekExpiryStatus,
  type WeekNotice,
  weekExpiryStatus,
  weekWindowNotices,
} from "./week-expiry.js";

/** `mode` of `cca auto status`: a priority in force wins, then `notify-only`, then the base mode (the file, or the environment). */
export const StatusMode = {
  Default: "default",
  Balance: "balance",
  NotifyOnly: "notify-only",
  Priority: "priority",
} as const;
export type StatusMode = (typeof StatusMode)[keyof typeof StatusMode];

/** The latest `config.migrated` events looked at for the `week-window-migrated` notice. */
const MIGRATION_EVENTS_LOOKED_AT = 20;

/** The fields `auto status --json` gained with the feature `auto-explain` (docs/APP-PROTOCOL.md). */
export interface StatusExtras {
  readonly mode: StatusMode;
  readonly lastDecision: LastDecision | null;
  readonly weekExpiry: WeekExpiryStatus;
  /** The same object as `priority status --json`; null when no priority is running. */
  readonly priority: PriorityStatus | null;
  readonly notices: readonly WeekNotice[];
}

/** The mode of the base decision: `balance` when the file or `CCA_AUTO_MODE` says so, else `default`; `notify-only` over it. */
export function modeOf(modes: AutoModes, env: Readonly<Record<string, string | undefined>>): StatusMode {
  if (modes.notifyOnly) return StatusMode.NotifyOnly;
  return effectiveAutoMode(modes, env) === AutoMode.Balance ? StatusMode.Balance : StatusMode.Default;
}

/** Things the owner should know: a saved week window that is not allowed, and the one-time change from 12 h to 15 h. */
async function noticesOf(eventsFile: string, config: AutoConfig, now: Date): Promise<readonly WeekNotice[]> {
  const migrated = weekWindowMigratedNotice(
    await readMigrationEvents(eventsFile, MIGRATION_EVENTS_LOOKED_AT),
  );
  return [...weekWindowNotices(config, now.toISOString()), ...(migrated === null ? [] : [migrated])];
}

export async function statusExtras(input: {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly config: AutoConfig;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<StatusExtras> {
  const { paths, clock, config } = input;
  const modes = (await readAutoModes(paths)).modes;
  const status = await priorityStatus({ paths, clock });
  return {
    mode: status.active ? StatusMode.Priority : modeOf(modes, input.env),
    lastDecision: await lastDecisionOf(paths.eventsFile),
    weekExpiry: weekExpiryStatus(config, modes.weekExpiryEnabled),
    priority: status.active ? status : null,
    notices: await noticesOf(paths.eventsFile, config, clock.now()),
  };
}
