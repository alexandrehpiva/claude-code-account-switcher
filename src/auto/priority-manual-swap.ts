// A manual swap (`cca swap`, `cca swap --undo`, the app's Use button) ends the priority in force, unless it moves to
// the priority's own account. A swap the priority itself makes (enter, return) never comes through here.
import type { OriginName } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { EventLog, EventType } from "../integration/events.js";
import type { AccountView } from "../integration/slot-model.js";
import { labelOf } from "./messages.js";
import { endsPriorityText } from "./priority-messages.js";
import { identityOf, PriorityEndReason, type PriorityState, PriorityStore } from "./priority-store.js";

/** The priority that a swap to `targetId` would end; null = none in force, or the swap goes to the priority account. */
export async function priorityEndedBySwapTo(
  paths: CcaPaths,
  targetId: string | null,
): Promise<PriorityState | null> {
  const { priority } = await new PriorityStore(paths.priorityFile, paths.priorityLastEndFile).load();
  if (priority === null || priority.accountId === targetId) return null;
  return priority;
}

/** The sentence a confirmation appends when the swap would end a priority ("... (hh:mm left)"); empty = it would not. */
export async function endsPriorityNote(
  paths: CcaPaths,
  clock: ClockPort,
  views: readonly AccountView[],
  targetId: string | null,
): Promise<string> {
  const priority = await priorityEndedBySwapTo(paths, targetId);
  if (priority === null) return "";
  const left = Math.max(0, Date.parse(priority.until) - clock.now().getTime());
  return ` ${endsPriorityText(labelOf(views, priority.accountId), left)}`;
}

/**
 * After a manual swap that committed: ends the priority with `manual-swap` and records it. Nothing to do when there
 * is none, or when the swap moved to the priority account. Returns the priority that ended (null = none). Never
 * throws: the swap already stands.
 */
export async function endPriorityAfterManualSwap(
  paths: CcaPaths,
  clock: ClockPort,
  targetId: string | null,
  origin: OriginName,
): Promise<PriorityState | null> {
  try {
    const store = new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
    const priority = await priorityEndedBySwapTo(paths, targetId);
    if (priority === null) return null;
    const now = clock.now();
    const ended = await store.end(PriorityEndReason.ManualSwap, now, identityOf(priority));
    if (ended === null) return null;
    await new EventLog(paths.eventsFile).append({
      version: 1,
      at: now.toISOString(),
      type: EventType.PriorityEnded,
      action: "ended",
      reason: PriorityEndReason.ManualSwap,
      from: ended.accountId,
      to: targetId,
      folder: "",
      thresholdPercent: 0,
      fiveHourPercent: null,
      blocked: false,
      applied: true,
      message: `The priority of ${ended.accountId} ended: the account was swapped by hand (manual-swap).`,
      unattended: false,
      origin,
    });
    return ended;
  } catch {
    // The swap already stands; the priority ends on the next run (the default rule decides from the slot).
    return null;
  }
}
