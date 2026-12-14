import type { AccountRecord } from "../core/types.js";
import type { Bucket } from "./cache.js";
import { HASH_PREFIX, ID_PREFIX } from "./cache.js";
import { ATTRIBUTION_VALUES, Attribution, type AttributionName, USAGE_REPORT_VERSION } from "./constants.js";
import type { ScanStats } from "./scanner.js";

const PERCENT_DECIMALS = 10;
const FULL_PERCENT = 100;

/** One line of the report: a day, an account (or none), a model, a speed and a region, with the counters of that group. */
export interface ReportBucket {
  readonly day: string;
  readonly accountId: string | null;
  readonly model: string;
  readonly fast: boolean;
  readonly inferenceGeo: string | null;
  readonly attribution: AttributionName;
  readonly responses: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheWrite5mTokens: number;
  readonly cacheWrite1hTokens: number;
  readonly cacheReadTokens: number;
  readonly webSearchRequests: number;
}

export interface AttributionShare {
  readonly responses: number;
  /** Input, output, cache write and cache read tokens together. */
  readonly tokens: number;
  /** Share of the window's tokens, 0 to 100 with one decimal. */
  readonly percent: number;
}

export interface UsageTokensReport {
  readonly version: typeof USAGE_REPORT_VERSION;
  readonly generatedAt: string;
  readonly from: string;
  readonly to: string;
  readonly timeZone: string;
  /** First day with any counted response, in the same zone; null when nothing was counted yet. */
  readonly coveredSince: string | null;
  /** How the accounts were found: `recorded` is measured, `timeline` is estimated from the swap journal. */
  readonly attribution: Readonly<Record<AttributionName, AttributionShare>>;
  /** This run's reading of the session files; all zeros and `refreshed: false` when the cache was only read. */
  readonly scan: ScanStats & { readonly refreshed: boolean };
  readonly buckets: readonly ReportBucket[];
}

export interface ReportInput {
  readonly buckets: readonly Bucket[];
  readonly accounts: readonly AccountRecord[];
  readonly from: string;
  readonly to: string;
  readonly timeZone: string;
  readonly generatedAt: string;
  readonly scan: ScanStats | null;
}

export function dayFormatter(timeZone: string): (atMs: number) => string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const cache = new Map<number, string>();
  return (atMs) => {
    const known = cache.get(atMs);
    if (known !== undefined) return known;
    const parts = formatter.formatToParts(new Date(atMs));
    const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "";
    const day = `${pick("year")}-${pick("month")}-${pick("day")}`;
    cache.set(atMs, day);
    return day;
  };
}

interface Resolved {
  readonly accountId: string | null;
  readonly attribution: AttributionName;
}

/** An identity hash maps to the first registered account that has it; one nobody registered stays unattributed. */
function resolveOwner(bucket: Bucket, accounts: readonly AccountRecord[]): Resolved {
  if (bucket.owner.startsWith(ID_PREFIX)) {
    return { accountId: bucket.owner.slice(ID_PREFIX.length), attribution: bucket.attribution };
  }
  if (bucket.owner.startsWith(HASH_PREFIX)) {
    const hash = bucket.owner.slice(HASH_PREFIX.length);
    const account = accounts.find((candidate) => candidate.accountHash === hash);
    return account === undefined
      ? { accountId: null, attribution: Attribution.Unknown }
      : { accountId: account.id, attribution: bucket.attribution };
  }
  return { accountId: null, attribution: Attribution.Unknown };
}

export function tokensOf(row: ReportBucket): number {
  return (
    row.inputTokens + row.outputTokens + row.cacheWrite5mTokens + row.cacheWrite1hTokens + row.cacheReadTokens
  );
}

function compareText(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

function percentOf(part: number, whole: number): number {
  return whole === 0 ? 0 : Math.round((part / whole) * FULL_PERCENT * PERCENT_DECIMALS) / PERCENT_DECIMALS;
}

/** Groups the cached counters by local day, account, model, speed, region and attribution, for the window asked. */
export function buildUsageReport(input: ReportInput): UsageTokensReport {
  const dayOf = dayFormatter(input.timeZone);
  const groups = new Map<string, ReportBucket>();
  let coveredSince: string | null = null;
  for (const bucket of input.buckets) {
    const day = dayOf(bucket.slot);
    if (coveredSince === null || day < coveredSince) coveredSince = day;
    if (day < input.from || day > input.to) continue;
    const { accountId, attribution } = resolveOwner(bucket, input.accounts);
    const key = JSON.stringify([day, accountId, bucket.model, bucket.fast, bucket.inferenceGeo, attribution]);
    const previous = groups.get(key);
    const counts = bucket.counts;
    groups.set(key, {
      day,
      accountId,
      model: bucket.model,
      fast: bucket.fast,
      inferenceGeo: bucket.inferenceGeo,
      attribution,
      responses: (previous?.responses ?? 0) + bucket.responses,
      inputTokens: (previous?.inputTokens ?? 0) + counts.input,
      outputTokens: (previous?.outputTokens ?? 0) + counts.output,
      cacheWrite5mTokens: (previous?.cacheWrite5mTokens ?? 0) + counts.cacheWrite5m,
      cacheWrite1hTokens: (previous?.cacheWrite1hTokens ?? 0) + counts.cacheWrite1h,
      cacheReadTokens: (previous?.cacheReadTokens ?? 0) + counts.cacheRead,
      webSearchRequests: (previous?.webSearchRequests ?? 0) + counts.webSearch,
    });
  }
  const buckets = [...groups.values()].sort(
    (a, b) =>
      compareText(a.day, b.day) ||
      compareText(a.accountId, b.accountId) ||
      compareText(a.model, b.model) ||
      Number(a.fast) - Number(b.fast) ||
      compareText(a.inferenceGeo, b.inferenceGeo) ||
      compareText(a.attribution, b.attribution),
  );
  const sums = new Map<AttributionName, { responses: number; tokens: number }>(
    ATTRIBUTION_VALUES.map((name) => [name, { responses: 0, tokens: 0 }]),
  );
  let all = 0;
  for (const row of buckets) {
    const sum = sums.get(row.attribution);
    const tokens = tokensOf(row);
    if (sum !== undefined) {
      sum.responses += row.responses;
      sum.tokens += tokens;
    }
    all += tokens;
  }
  const share = (name: AttributionName): AttributionShare => {
    const sum = sums.get(name) ?? { responses: 0, tokens: 0 };
    return { responses: sum.responses, tokens: sum.tokens, percent: percentOf(sum.tokens, all) };
  };
  return {
    version: USAGE_REPORT_VERSION,
    generatedAt: input.generatedAt,
    from: input.from,
    to: input.to,
    timeZone: input.timeZone,
    coveredSince,
    attribution: {
      recorded: share(Attribution.Recorded),
      timeline: share(Attribution.Timeline),
      unknown: share(Attribution.Unknown),
    },
    scan: {
      filesTotal: input.scan?.filesTotal ?? 0,
      filesRead: input.scan?.filesRead ?? 0,
      newResponses: input.scan?.newResponses ?? 0,
      duplicateResponses: input.scan?.duplicateResponses ?? 0,
      skippedLines: input.scan?.skippedLines ?? 0,
      refreshed: input.scan !== null,
    },
    buckets,
  };
}
