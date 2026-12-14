import { z } from "zod";
import type { AccountId, ClockPort, UsageSample } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";

export const DEFAULT_CACHE_TTL_MS = 5 * 60_000;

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
const cacheFileSchema = z.strictObject({
  version: z.literal(1),
  entries: z.record(
    z.string(),
    z.strictObject({
      cachedAt: z.iso.datetime({ offset: true }),
      sample: sampleSchema,
      /** Identity of the folder when it was measured (see `AccountSnapshot.liveHashes`); absent in older files. */
      identityHash: z.string().optional(),
    }),
  ),
});
type CacheFile = z.infer<typeof cacheFileSchema>;

/** File-based sample cache with a TTL, so `claude -p /usage` does not run on every `status`. */
export class UsageCache {
  constructor(
    private readonly file: string,
    private readonly clock: ClockPort,
    private readonly ttlMs: number = DEFAULT_CACHE_TTL_MS,
  ) {}

  /**
   * Samples still within the TTL. An unreadable file is the same as an empty cache (the cache is never a source of
   * errors). With `identity` (what each folder is logged in as now), a sample measured under another identity is
   * dropped: a folder that was logged in again must not keep showing the old account's numbers.
   */
  async fresh(identity?: ReadonlyMap<AccountId, string>): Promise<Map<AccountId, UsageSample>> {
    const now = this.clock.now().getTime();
    const result = new Map<AccountId, UsageSample>();
    for (const [accountId, entry] of Object.entries((await this.read()).entries)) {
      const current = identity?.get(accountId);
      if (entry.identityHash !== undefined && current !== undefined && entry.identityHash !== current)
        continue;
      if (now - Date.parse(entry.cachedAt) <= this.ttlMs) result.set(accountId, entry.sample);
    }
    return result;
  }

  async store(samples: readonly UsageSample[], identity?: ReadonlyMap<AccountId, string>): Promise<void> {
    if (samples.length === 0) return;
    await withFileLock(this.file, async () => {
      const current = await this.read();
      const cachedAt = this.clock.now().toISOString();
      const entries = { ...current.entries };
      for (const sample of samples) {
        // A slower process must not put an older measurement over a newer one another process just stored.
        const known = entries[sample.accountId]?.sample;
        if (known !== undefined && Date.parse(known.measuredAt) > Date.parse(sample.measuredAt)) continue;
        const identityHash = identity?.get(sample.accountId);
        entries[sample.accountId] = {
          cachedAt,
          sample,
          ...(identityHash === undefined ? {} : { identityHash }),
        };
      }
      await writeJsonAtomic(this.file, { version: 1, entries });
    });
  }

  private async read(): Promise<CacheFile> {
    try {
      const parsed = cacheFileSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : { version: 1, entries: {} };
    } catch {
      return { version: 1, entries: {} };
    }
  }
}
