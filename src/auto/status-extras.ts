import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { type AutoConfig, AutoConfigStore } from "./auto-config.js";
import { type LastDecision, lastDecisionOf, readMigrationEvents } from "./decisions-reader.js";
import { AUTO_DEFAULT_ON_MESSAGE, weekWindowMigratedNotice } from "./migrations.js";
import { effectiveAutoMode } from "./mode-decider.js";
import { AutoMode, type AutoModes, readAutoModes } from "./modes-store.js";
import { type PriorityStatus, priorityStatus } from "./priority-status.js";
import { PriorityStore } from "./priority-store.js";
import {
  type WeekExpiryStatus,
  type WeekNotice,
  WeekNoticeCode,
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

/**
 * A settings file that exists but cannot be used is ignored and the defaults decide, as before; the notice only says so.
 * Built from the files every time, so it stays until the file is fixed (or, for the priority, ended by the monitor).
 */
export async function fileNotices(
  paths: Pick<CcaPaths, "autoConfigFile" | "autoModesFile" | "priorityFile" | "priorityLastEndFile">,
  now: Date,
  only: { readonly priority: boolean },
): Promise<readonly WeekNotice[]> {
  const at = now.toISOString();
  const notices: WeekNotice[] = [];
  // Derived from the files, so it needs nothing written: it stays while there is no auto.json and goes when one exists.
  if ((await new AutoConfigStore(paths.autoConfigFile).fingerprint()) === "absent") {
    notices.push({ code: WeekNoticeCode.AutoDefaultOn, at, message: AUTO_DEFAULT_ON_MESSAGE });
  }
  if ((await readAutoModes(paths)).problem) {
    notices.push({
      code: WeekNoticeCode.ModesFileInvalid,
      at,
      message:
        "The modes file (auto-modes.json) cannot be used: it is broken or comes from a newer cca. It is ignored and the default settings apply. The file was not changed.",
    });
  }
  if (
    only.priority &&
    (await new PriorityStore(paths.priorityFile, paths.priorityLastEndFile).load()).invalid
  ) {
    notices.push({
      code: WeekNoticeCode.PriorityFileInvalid,
      at,
      message:
        "The priority file (priority.json) cannot be used. It is ignored, as if no priority were running, and the default rules apply.",
    });
  }
  return notices;
}

/** Things the owner should know: a saved week window that is not allowed, the one-time change from 12 h to 15 h, an unusable settings file. */
async function noticesOf(paths: CcaPaths, config: AutoConfig, now: Date): Promise<readonly WeekNotice[]> {
  const migrated = weekWindowMigratedNotice(
    await readMigrationEvents(paths.eventsFile, MIGRATION_EVENTS_LOOKED_AT),
  );
  return [
    ...weekWindowNotices(config, now.toISOString()),
    ...(migrated === null ? [] : [migrated]),
    ...(await fileNotices(paths, now, { priority: true })),
  ];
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
    notices: await noticesOf(paths, config, clock.now()),
  };
}
