import { readdir } from "node:fs/promises";
import type { AccountId, ClockPort } from "../core/types.js";
import { JournalKind, StepStatus, SwapOutcome, SwapStep } from "../swap/constants.js";
import { type JournalRecord, JournalStore } from "../swap/journal.js";

interface TimelineEntry {
  readonly atMs: number;
  readonly accountId: AccountId;
}

/** Which account held the default login at an instant, from the swap journal. */
export class AccountTimeline {
  private readonly entries: readonly TimelineEntry[];

  constructor(entries: readonly TimelineEntry[]) {
    this.entries = [...entries].sort((a, b) => a.atMs - b.atMs);
  }

  /** The account after the last switch at or before the instant; null before the first switch. */
  accountAt(atMs: number): AccountId | null {
    let low = 0;
    let high = this.entries.length - 1;
    let found: TimelineEntry | undefined;
    while (low <= high) {
      const middle = (low + high) >> 1;
      const entry = this.entries[middle];
      if (entry === undefined) break;
      if (entry.atMs <= atMs) {
        found = entry;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return found?.accountId ?? null;
  }

  get size(): number {
    return this.entries.length;
  }
}

/** The instant the new credential was in place: the write step when the journal has it, else the end of the swap. */
function switchedAtMs(record: JournalRecord): number | null {
  const written = record.steps.find(
    (step) => step.step === SwapStep.WriteCredential && step.status === StepStatus.Done,
  );
  const at = written?.at ?? record.finishedAt;
  if (at === null) return null;
  const ms = Date.parse(at);
  return Number.isNaN(ms) ? null : ms;
}

function isEffectiveSwitch(record: JournalRecord): boolean {
  const kinds: readonly string[] = [JournalKind.Swap, JournalKind.Undo, JournalKind.Restore];
  const outcomes: readonly string[] = [SwapOutcome.Committed, SwapOutcome.Restored];
  return kinds.includes(record.kind) && outcomes.includes(record.outcome) && record.to !== null;
}

/**
 * Reads the swap journal (ids and times only) into a timeline. A journal file that cannot be read is skipped: it only
 * means that stretch of time cannot be told, never an error that stops the count.
 */
export async function loadTimeline(journalDir: string, clock: ClockPort): Promise<AccountTimeline> {
  const store = new JournalStore(journalDir, clock);
  let names: string[];
  try {
    names = (await readdir(journalDir)).filter((name) => name.endsWith(".json"));
  } catch {
    return new AccountTimeline([]);
  }
  const entries: TimelineEntry[] = [];
  for (const name of names) {
    let record: JournalRecord | undefined;
    try {
      record = await store.get(name.slice(0, -".json".length));
    } catch {
      continue;
    }
    if (record === undefined || !isEffectiveSwitch(record) || record.to === null) continue;
    const atMs = switchedAtMs(record);
    if (atMs !== null) entries.push({ atMs, accountId: record.to });
  }
  return new AccountTimeline(entries);
}
