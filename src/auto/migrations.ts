// One-time changes `cca` makes to the saved settings on the first run of the monitor. Reading commands never run
// them; a failure here is swallowed (the monitor must keep running) and the change is tried again on the next run.
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { AutoConfigStore } from "./auto-config.js";
import { readAutoModes, updateAutoModes } from "./modes-store.js";
import {
  DEFAULT_WEEK_WINDOW_HOURS,
  PREVIOUS_WEEK_WINDOW_HOURS,
  WEEK_WINDOW_FIELDS,
  WEEK_WINDOW_MIGRATION,
  type WeekNotice,
  WeekNoticeCode,
  type WeekWindowField,
} from "./week-expiry.js";

export interface MigrationDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** Sends the notice through the notification path of the other notices; true = handled. */
  readonly notify: (text: string) => Promise<boolean>;
}

export const WeekWindowMigration = {
  /** Fields that were 12 became 15. */
  Migrated: "migrated",
  /** Nothing was 12: only the marker was written. */
  MarkedOnly: "marked-only",
  /** Already done, nothing to read, or a file that cannot be used: nothing changed. */
  Skipped: "skipped",
} as const;
export type WeekWindowMigration = (typeof WeekWindowMigration)[keyof typeof WeekWindowMigration];

function sentenceOf(fields: readonly WeekWindowField[]): string {
  const names = fields.join(" and ");
  return `The week windows changed from ${PREVIOUS_WEEK_WINDOW_HOURS} h to ${DEFAULT_WEEK_WINDOW_HOURS} h (${names}). 12 h is no longer a valid window; use any multiple of 5 from 5 h up.`;
}

function migratedEvent(at: Date, message: string): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type: EventType.ConfigMigrated,
    action: "migrated",
    reason: WEEK_WINDOW_MIGRATION,
    from: null,
    to: null,
    folder: "",
    thresholdPercent: 0,
    fiveHourPercent: null,
    blocked: false,
    applied: true,
    message,
  };
}

/**
 * The week windows moved from 12 h to 15 h. On the first run of the monitor, a saved `harvestWeekHours` or
 * `nearResetWeekHours` of exactly 12 becomes 15 (each field on its own; 10 or 20 stay), under the file lock, once:
 * the marker `week-window-15` in `auto-modes.json` ends it, the event `config.migrated` records it and one notice is
 * sent. Without a usable `auto.json` (missing or invalid) nothing is done and no marker is written, so a file that
 * appears later is still migrated.
 */
export async function migrateWeekWindows(deps: MigrationDeps): Promise<WeekWindowMigration> {
  const { paths, clock } = deps;
  try {
    const reading = await readAutoModes(paths);
    if (reading.problem || reading.modes.migrations.includes(WEEK_WINDOW_MIGRATION)) {
      return WeekWindowMigration.Skipped;
    }
    const changed: WeekWindowField[] = [];
    const store = new AutoConfigStore(paths.autoConfigFile);
    const config = await store.modifyIfPresent((current) => {
      const next = { ...current };
      for (const field of WEEK_WINDOW_FIELDS) {
        if (current[field] !== PREVIOUS_WEEK_WINDOW_HOURS) continue;
        next[field] = DEFAULT_WEEK_WINDOW_HOURS;
        changed.push(field);
      }
      return next;
    });
    if (config === null) return WeekWindowMigration.Skipped;
    // The config is written first: if the marker fails, the next run finds no 12 left and only adds the marker.
    await updateAutoModes(paths, (modes) =>
      modes.migrations.includes(WEEK_WINDOW_MIGRATION)
        ? modes
        : { ...modes, migrations: [...modes.migrations, WEEK_WINDOW_MIGRATION] },
    );
    if (changed.length === 0) return WeekWindowMigration.MarkedOnly;
    const message = sentenceOf(changed);
    await new EventLog(paths.eventsFile).append(migratedEvent(clock.now(), message));
    await deps.notify(message);
    return WeekWindowMigration.Migrated;
  } catch {
    return WeekWindowMigration.Skipped;
  }
}

/** Marker in `auto-modes.json` (and `reason` of the event) of the one-time notice that automatic swap is on by default. */
export const AUTO_DEFAULT_ON_MARKER = "auto-default-on";

/** What the owner is told: the same sentence in the notice of `auto status` and in the one-time notification. */
export const AUTO_DEFAULT_ON_MESSAGE =
  "Automatic swap is on by default. cca swaps accounts by itself when the one in use nears its limit. To turn it off: cca auto disable.";

export const DefaultOnNotice = {
  /** The notification was handed to the notifier (and the event written). */
  Sent: "sent",
  /** Nothing to tell: already told, or a file exists, or the marker could not be written. */
  Skipped: "skipped",
} as const;
export type DefaultOnNotice = (typeof DefaultOnNotice)[keyof typeof DefaultOnNotice];

/**
 * The first monitor run that acts on the built-in default (there is no `auto.json`, so automatic swap is on) tells the
 * owner once: the marker `auto-default-on` in `auto-modes.json`, the event `config.default-on` and one notification.
 * Nothing is written to `auto.json`. The marker is written first, under the lock of `auto-modes.json`, so two runs
 * never both tell, and a notification that fails is never retried and never stops the run (the notice of
 * `auto status` stays while there is no file). A file that exists means nothing to tell and no marker.
 */
export async function announceDefaultOn(deps: MigrationDeps): Promise<DefaultOnNotice> {
  const { paths, clock } = deps;
  try {
    if ((await new AutoConfigStore(paths.autoConfigFile).fingerprint()) !== "absent") {
      return DefaultOnNotice.Skipped;
    }
    let first = false;
    await updateAutoModes(paths, (modes) => {
      if (modes.migrations.includes(AUTO_DEFAULT_ON_MARKER)) return modes;
      first = true;
      return { ...modes, migrations: [...modes.migrations, AUTO_DEFAULT_ON_MARKER] };
    });
    if (!first) return DefaultOnNotice.Skipped;
    await new EventLog(paths.eventsFile).append({
      ...migratedEvent(clock.now(), AUTO_DEFAULT_ON_MESSAGE),
      type: EventType.ConfigDefaultOn,
      action: "default-on",
      reason: AUTO_DEFAULT_ON_MARKER,
    });
    await deps.notify(AUTO_DEFAULT_ON_MESSAGE);
    return DefaultOnNotice.Sent;
  } catch {
    return DefaultOnNotice.Skipped;
  }
}

/** `week-window-migrated` for `auto status`: the latest `config.migrated` event of the week windows, or null. */
export function weekWindowMigratedNotice(
  events: readonly Pick<CcaEvent, "type" | "reason" | "at" | "message">[],
): WeekNotice | null {
  let latest: Pick<CcaEvent, "at" | "message"> | null = null;
  for (const event of events) {
    if (event.type !== EventType.ConfigMigrated || event.reason !== WEEK_WINDOW_MIGRATION) continue;
    if (latest === null || Date.parse(event.at) >= Date.parse(latest.at)) latest = event;
  }
  return latest === null ? null : { code: WeekNoticeCode.Migrated, at: latest.at, message: latest.message };
}
