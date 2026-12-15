// The last swap made by the owner, by hand, for `respectManualMinutes`. Read from the swap journal: a committed swap
// whose origin is `manual-swap` (the terminal) or `app` (the app's window). A swap that came from the schedule, the
// hook, a client, an agent or from outside cca is not the owner's choice and does not count.
import { readdir } from "node:fs/promises";
import { MANUAL_ORIGINS } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { SwapOutcome } from "../swap/constants.js";
import { JournalStore } from "../swap/journal.js";
import type { ManualSwapRespect } from "./unattended-decision.js";

/** The journals looked at, newest first, before giving up: the newest committed swap is almost always among them. */
const JOURNALS_LOOKED_AT = 30;

/**
 * The instant of the newest committed swap, when that swap was manual; null when it was not (a later automatic swap
 * means the owner's choice is no longer the one in the slot) or there is none. Never throws: an unreadable journal
 * only means the rule has nothing to respect.
 */
export async function lastManualSwapAt(
  paths: Pick<CcaPaths, "journalDir">,
  clock: ClockPort,
): Promise<Date | null> {
  try {
    const names = (await readdir(paths.journalDir))
      .filter((name) => name.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, JOURNALS_LOOKED_AT);
    const store = new JournalStore(paths.journalDir, clock);
    for (const name of names) {
      const record = await store.get(name.slice(0, -".json".length));
      if (record === undefined || record.outcome !== SwapOutcome.Committed || record.finishedAt === null) {
        continue;
      }
      return MANUAL_ORIGINS.has(record.origin ?? "") ? new Date(record.finishedAt) : null;
    }
  } catch {
    // No journal folder yet, or a file that cannot be read.
  }
  return null;
}

/** The input of the decision for `respectManualMinutes`: null when the rule is off or there is no manual swap. */
export async function manualSwapRespect(
  paths: Pick<CcaPaths, "journalDir">,
  clock: ClockPort,
  respectManualMinutes: number,
): Promise<ManualSwapRespect | null> {
  if (respectManualMinutes <= 0) return null;
  const at = await lastManualSwapAt(paths, clock);
  return at === null ? null : { at, minutes: respectManualMinutes };
}
