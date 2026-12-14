import { Origin } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { EventLog, EventType } from "../integration/events.js";
import type { ConfirmationRecord } from "./confirmation.js";

export interface AppAudit {
  /** Stable code of what happened (`account-add`, `account-remove`, `settings-set`...). */
  readonly action: string;
  /** Short reason code, for example `<key>=<value>` of a setting. Never a secret. */
  readonly reason: string;
  /** Sentence in English, ready for the owner. Never a secret. */
  readonly message: string;
  /** How the owner agreed, when the app mode asked. Absent for a change that needs no confirmation. */
  readonly confirmation?: ConfirmationRecord;
}

/**
 * Records in `events.jsonl` that a change came from the app mode, and by which confirmation method. A failure to
 * write the record never undoes the change: the journal is a record, and the change already stands.
 */
export async function recordAppAction(paths: CcaPaths, clock: ClockPort, audit: AppAudit): Promise<void> {
  const how = audit.confirmation === undefined ? "" : ` (confirmed in the app: ${audit.confirmation.method})`;
  try {
    await new EventLog(paths.eventsFile).append({
      version: 1,
      at: clock.now().toISOString(),
      type: EventType.AppAction,
      action: audit.action,
      reason: audit.reason,
      from: null,
      to: null,
      folder: "",
      thresholdPercent: 0,
      fiveHourPercent: null,
      blocked: false,
      applied: true,
      message: `${audit.message}${how}`,
      unattended: false,
      origin: Origin.App,
    });
  } catch {
    // The change stands even if the record could not be written.
  }
}
