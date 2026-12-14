import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { ErrorCode } from "../core/error-codes.js";
import { isNotFound } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { ATTRIBUTION_VALUES, type AttributionName, USAGE_CACHE_VERSION } from "./constants.js";
import type { TokenCounts } from "./record-parser.js";

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const count = z.number().int().nonnegative();

/** Who a bucket belongs to: `h:<hash>` (identity hash a session wrote), `i:<id>` (an account id) or `` (nobody known). */
export type Owner = string;
export const OWNER_UNKNOWN: Owner = "";
export const HASH_PREFIX = "h:";
export const ID_PREFIX = "i:";

/**
 * Totals of one slot, model, speed, region, owner and attribution. A tuple keeps the file small:
 * [slot, model, fast, geo, owner, attribution, responses, input, output, cacheWrite5m, cacheWrite1h, cacheRead, web].
 */
const bucketSchema = z.tuple([
  count,
  z.string(),
  z.boolean(),
  z.string().nullable(),
  z.string(),
  z.enum(ATTRIBUTION_VALUES),
  count,
  count,
  count,
  count,
  count,
  count,
  count,
]);
type BucketTuple = z.infer<typeof bucketSchema>;

const cacheSchema = z.object({
  version: z.literal(USAGE_CACHE_VERSION),
  /** Per file (digest of its path): bytes already read and the account its latest `session-owner` record named. */
  files: z.record(z.string(), z.object({ offset: count, owner: z.string().nullable() })),
  /** Digests of the responses already counted, so a response copied into another file is counted once. */
  seen: z.array(z.string()),
  /** Latest account hash a session named, by digest of the session id (for the files of its subagents). */
  sessionOwners: z.record(z.string(), z.string()),
  buckets: z.array(bucketSchema),
});

export interface FileState {
  offset: number;
  owner: string | null;
}

/** One group of counters, as the report reads it. */
export interface Bucket {
  readonly slot: number;
  readonly model: string;
  readonly fast: boolean;
  readonly inferenceGeo: string | null;
  readonly owner: Owner;
  readonly attribution: AttributionName;
  readonly responses: number;
  readonly counts: TokenCounts;
}

function bucketKey(parts: readonly unknown[]): string {
  return JSON.stringify(parts);
}

/** The incremental cache: what was read, what was counted and the totals. It survives the deletion of old session files. */
export class UsageCache {
  readonly files = new Map<string, FileState>();
  readonly seen = new Set<string>();
  readonly sessionOwners = new Map<string, string>();
  private readonly buckets = new Map<string, BucketTuple>();

  add(
    slot: number,
    model: string,
    fast: boolean,
    inferenceGeo: string | null,
    owner: Owner,
    attribution: AttributionName,
    counts: TokenCounts,
  ): void {
    const key = bucketKey([slot, model, fast, inferenceGeo, owner, attribution]);
    const row = this.buckets.get(key);
    if (row === undefined) {
      this.buckets.set(key, [
        slot,
        model,
        fast,
        inferenceGeo,
        owner,
        attribution,
        1,
        counts.input,
        counts.output,
        counts.cacheWrite5m,
        counts.cacheWrite1h,
        counts.cacheRead,
        counts.webSearch,
      ]);
      return;
    }
    row[6] += 1;
    row[7] += counts.input;
    row[8] += counts.output;
    row[9] += counts.cacheWrite5m;
    row[10] += counts.cacheWrite1h;
    row[11] += counts.cacheRead;
    row[12] += counts.webSearch;
  }

  allBuckets(): Bucket[] {
    return [...this.buckets.values()].map((row) => ({
      slot: row[0],
      model: row[1],
      fast: row[2],
      inferenceGeo: row[3],
      owner: row[4],
      attribution: row[5],
      responses: row[6],
      counts: {
        input: row[7],
        output: row[8],
        cacheWrite5m: row[9],
        cacheWrite1h: row[10],
        cacheRead: row[11],
        webSearch: row[12],
      },
    }));
  }

  private toDocument(): z.infer<typeof cacheSchema> {
    return {
      version: USAGE_CACHE_VERSION,
      files: Object.fromEntries(this.files),
      seen: [...this.seen],
      sessionOwners: Object.fromEntries(this.sessionOwners),
      buckets: [...this.buckets.values()],
    };
  }

  static fromDocument(document: z.infer<typeof cacheSchema>): UsageCache {
    const cache = new UsageCache();
    for (const [key, state] of Object.entries(document.files)) cache.files.set(key, { ...state });
    for (const key of document.seen) cache.seen.add(key);
    for (const [key, owner] of Object.entries(document.sessionOwners)) cache.sessionOwners.set(key, owner);
    for (const row of document.buckets) {
      cache.buckets.set(bucketKey([row[0], row[1], row[2], row[3], row[4], row[5]]), [...row]);
    }
    return cache;
  }

  /** Atomic write (temporary file and rename), mode 0600 in a 0700 folder, compact JSON. */
  async save(file: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(this.toDocument()), { mode: PRIVATE_FILE_MODE });
      await rename(temporary, file);
      await chmod(file, PRIVATE_FILE_MODE);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /**
   * A missing file is an empty cache. A file that cannot be read is an error and is left untouched: it holds the
   * totals of sessions Claude Code may already have deleted, so it is never replaced silently.
   */
  static async load(file: string): Promise<UsageCache> {
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return new UsageCache();
      throw error;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new UserFacingError(
        "The usage cache is not valid JSON. It was left untouched; move it away to start over.",
        ErrorCode.ConfigInvalid,
      );
    }
    const parsed = cacheSchema.safeParse(raw);
    if (!parsed.success) {
      throw new UserFacingError(
        "The usage cache has an unexpected format. It was left untouched; move it away to start over.",
        ErrorCode.ConfigInvalid,
      );
    }
    return UsageCache.fromDocument(parsed.data);
  }
}
