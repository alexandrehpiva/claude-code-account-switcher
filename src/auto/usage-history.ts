import { z } from "zod";
import type { AccountId, UsageSample } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { type BurnProfile, learnBurnProfile, mergeBurnProfile, PROFILE_MAX_AGE_MS } from "./capacity.js";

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
const profileSchema = z.strictObject({
  peakPerMinute: z.number().min(0),
  p90PerMinute: z.number().min(0),
  observations: z.number().int().min(0),
  updatedAt: z.iso.datetime({ offset: true }),
});
const historySchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(z.string(), z.array(sampleSchema)),
  /** Burn profile per account (see capacity.ts). Optional: files written before it existed have none. */
  profiles: z.record(z.string(), profileSchema).optional(),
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

  /** Burn profiles per account (learned from the rising stretches of the history and kept across runs). */
  async loadProfiles(): Promise<Map<AccountId, BurnProfile>> {
    const file = await this.read();
    return new Map(Object.entries(file.profiles ?? {}));
  }

  /** Appends the measurements (no duplicate account + time), prunes anything over 6 h old and caps at 100 per account. */
  async record(samples: readonly UsageSample[], now: Date): Promise<void> {
    if (samples.length === 0) return;
    // Read-merge-write under the file lock: the scheduled tick and the limit hook record at the same time, and each
    // must add to what the other wrote, not replace it.
    await withFileLock(this.file, () => this.merge(samples, now));
  }

  private async merge(samples: readonly UsageSample[], now: Date): Promise<void> {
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
    const profiles = this.updatedProfiles(current.profiles ?? {}, pruned, now);
    await writeJsonAtomic(
      this.file,
      Object.keys(profiles).length === 0
        ? { version: 1, entries: pruned }
        : { version: 1, entries: pruned, profiles },
    );
  }

  /** Relearns each account's profile from its retained measurements; an account with nothing rising keeps the stored one until it is too old. */
  private updatedProfiles(
    stored: Record<string, BurnProfile>,
    entries: Record<string, UsageSample[]>,
    now: Date,
  ): Record<string, BurnProfile> {
    const profiles: Record<string, BurnProfile> = {};
    for (const accountId of new Set([...Object.keys(stored), ...Object.keys(entries)])) {
      const merged = mergeBurnProfile(stored[accountId], learnBurnProfile(entries[accountId] ?? [], now));
      if (merged !== null && now.getTime() - Date.parse(merged.updatedAt) <= PROFILE_MAX_AGE_MS) {
        profiles[accountId] = merged;
      }
    }
    return profiles;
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
