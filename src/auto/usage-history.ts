import { z } from "zod";
import type { AccountId, UsageSample } from "../core/types.js";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";

/** Points older than this (ms) are pruned. */
export const HISTORY_RETENTION_MS = 6 * 60 * 60_000;
/** Maximum number of measurements kept per account. */
export const HISTORY_MAX_SAMPLES_PER_ACCOUNT = 100;

const nullableIso = z.iso.datetime({ offset: true }).nullable();
const sampleSchema = z.strictObject({
  accountId: z.string().min(1),
  measuredAt: z.iso.datetime({ offset: true }),
  source: z.enum(["usage-command", "rate-limit-header", "statusline", "fixture"]),
  fiveHourPercent: z.number().nullable(),
  fiveHourResetsAt: nullableIso,
  weeklyPercent: z.number().nullable(),
  weeklyResetsAt: nullableIso,
  blocked: z.boolean(),
});
const historySchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(z.string(), z.array(sampleSchema)),
});
type HistoryFile = z.infer<typeof historySchema>;

/**
 * Short per-account measurement history (`usage-history.json`, 0600), for the auto-swap usage projection.
 * Only ids, times and percentages (UsageSample carries no secret). A missing or unreadable file is treated
 * as empty: the history never brings the job down.
 */
export class UsageHistoryStore {
  constructor(private readonly file: string) {}

  /** Measurements per account, oldest to newest. */
  async load(): Promise<Map<AccountId, UsageSample[]>> {
    const file = await this.read();
    return new Map(
      Object.entries(file.entries).map(([accountId, samples]) => [accountId, sortedByTime(samples)]),
    );
  }

  /** Appends the measurements (no duplicate account + time), prunes anything over 6 h old and caps at 100 per account. */
  async record(samples: readonly UsageSample[], now: Date): Promise<void> {
    if (samples.length === 0) return;
    const current = await this.read();
    const cutoff = now.getTime() - HISTORY_RETENTION_MS;
    const entries: Record<string, UsageSample[]> = {};
    for (const [accountId, existing] of Object.entries(current.entries)) entries[accountId] = [...existing];
    for (const sample of samples) {
      const list = entries[sample.accountId] ?? [];
      if (!list.some((known) => known.measuredAt === sample.measuredAt)) list.push(sample);
      entries[sample.accountId] = list;
    }
    const pruned: Record<string, UsageSample[]> = {};
    for (const [accountId, list] of Object.entries(entries)) {
      const kept = sortedByTime(list)
        .filter((sample) => Date.parse(sample.measuredAt) >= cutoff)
        .slice(-HISTORY_MAX_SAMPLES_PER_ACCOUNT);
      if (kept.length > 0) pruned[accountId] = kept;
    }
    await writeJsonAtomic(this.file, { version: 1, entries: pruned });
  }

  private async read(): Promise<HistoryFile> {
    try {
      const parsed = historySchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : { version: 1, entries: {} };
    } catch {
      return { version: 1, entries: {} };
    }
  }
}

function sortedByTime(samples: readonly UsageSample[]): UsageSample[] {
  return [...samples].sort((left, right) => Date.parse(left.measuredAt) - Date.parse(right.measuredAt));
}
