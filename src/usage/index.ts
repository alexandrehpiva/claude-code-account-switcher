import type { CcaPaths } from "../core/paths.js";
import type { AccountRecord, ClockPort } from "../core/types.js";
import { UsageCache } from "./cache.js";
import { buildUsageReport, type UsageTokensReport } from "./report.js";
import { refreshUsageCache, type ScanStats } from "./scanner.js";

export interface UsageTokensRequest {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly accounts: readonly AccountRecord[];
  readonly from: string;
  readonly to: string;
  readonly timeZone: string;
  /** false = report from the cache as it is, without reading the session files. */
  readonly refresh: boolean;
}

/** Updates the incremental cache (unless told not to) and builds the report for the window. */
export async function usageTokens(request: UsageTokensRequest): Promise<UsageTokensReport> {
  const cache = await UsageCache.load(request.paths.usageCacheFile);
  let scan: ScanStats | null = null;
  if (request.refresh) {
    scan = await refreshUsageCache(request, cache);
    await cache.save(request.paths.usageCacheFile);
  }
  return buildUsageReport({
    buckets: cache.allBuckets(),
    accounts: request.accounts,
    from: request.from,
    to: request.to,
    timeZone: request.timeZone,
    generatedAt: request.clock.now().toISOString(),
    scan,
  });
}
