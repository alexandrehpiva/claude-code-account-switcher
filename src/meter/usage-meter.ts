import type { AccountId, AccountRecord, ClockPort, UsageSample } from "../core/types.js";
import type { UsageCache } from "./usage-cache.js";
import { hasUsageData } from "./usage-math.js";
import { type UsageSource, UsageSourceError } from "./usage-source.js";

export const MeterOrigin = {
  Cache: "cache",
  Source: "source",
  None: "none",
} as const;
export type MeterOrigin = (typeof MeterOrigin)[keyof typeof MeterOrigin];

/** Usage reading for an account. `measured` = false means "not measured" (never an exception). */
export interface MeterReading {
  readonly accountId: AccountId;
  readonly sample: UsageSample;
  readonly measured: boolean;
  readonly origin: MeterOrigin;
  /** Source failures as text that is safe to show (no process output). */
  readonly failures: readonly string[];
}

export interface UsageMeterOptions {
  readonly sources: readonly UsageSource[];
  readonly cache: UsageCache;
  readonly clock: ClockPort;
}

export interface MeasureOptions {
  /** false = cache and file sources only; never runs `claude`. */
  readonly live: boolean;
  /** true = ignores the cache and measures again (used when the limit has just appeared). */
  readonly fresh?: boolean;
  /** Accounts to measure again even when `fresh` is off (the rest may come from the cache). */
  readonly freshAccounts?: ReadonlySet<AccountId>;
  /** What each account folder is logged in as now; a cached sample taken under another identity is not reused. */
  readonly identity?: ReadonlyMap<AccountId, string>;
}

/**
 * Measures account usage: cache with a TTL, then the sources in the given order (those that run a process only with `live`).
 * Duplicate accounts (same `accountHash`) are measured once and the sample applies to the whole group.
 * A source failure becomes a "not measured" sample; the meter never throws because of a source.
 */
export class UsageMeter {
  constructor(private readonly options: UsageMeterOptions) {}

  async measure(accounts: readonly AccountRecord[], options: MeasureOptions): Promise<MeterReading[]> {
    const cached = options.fresh === true ? new Map() : await this.options.cache.fresh(options.identity);
    const groups = groupByRealAccount(accounts);
    const results = new Map<AccountId, MeterReading>();

    await Promise.all(
      groups.map(async (group) => {
        // An account that exists only in the vault (no folder) cannot be measured by a process: try the members with their
        // own folder first and move on to the next of the group until one measures. They are all the same real account,
        // so any measurement applies to the whole group.
        const ordered = [...group].sort(
          (a, b) => Number(a.configDir === null) - Number(b.configDir === null),
        );
        let reading: MeterReading | undefined;
        for (const member of ordered) {
          const bypass =
            options.freshAccounts !== undefined && group.some((m) => options.freshAccounts?.has(m.id));
          reading = await this.measureOne(member, options, bypass ? undefined : cached.get(member.id));
          if (reading.measured) break;
        }
        if (reading === undefined) return;
        for (const account of group) {
          results.set(account.id, {
            ...reading,
            accountId: account.id,
            sample: { ...reading.sample, accountId: account.id },
          });
        }
      }),
    );

    const fresh = [...results.values()]
      .filter((reading) => reading.origin === MeterOrigin.Source)
      .map((reading) => reading.sample);
    try {
      await this.options.cache.store(fresh, options.identity);
    } catch {
      // Writing the cache is an optimization: failing here must not break status.
    }
    return accounts.flatMap((account) => {
      const reading = results.get(account.id);
      return reading === undefined ? [] : [reading];
    });
  }

  private async measureOne(
    account: AccountRecord,
    options: MeasureOptions,
    cachedSample: UsageSample | undefined,
  ): Promise<MeterReading> {
    if (cachedSample !== undefined) {
      return {
        accountId: account.id,
        sample: cachedSample,
        measured: true,
        origin: MeterOrigin.Cache,
        failures: [],
      };
    }
    const failures: string[] = [];
    let lastKind: UsageSample["source"] = "fixture";
    for (const source of this.options.sources) {
      if (source.spawnsProcess && !options.live) continue;
      lastKind = source.kind;
      try {
        const sample = await source.read(account);
        if (sample !== null && hasUsageData(sample)) {
          return { accountId: account.id, sample, measured: true, origin: MeterOrigin.Source, failures };
        }
      } catch (error) {
        failures.push(
          `${source.kind}: ${error instanceof UsageSourceError ? error.message : "failed to read the source"}`,
        );
      }
    }
    return {
      accountId: account.id,
      sample: unmeasuredSample(account.id, lastKind, this.options.clock.now()),
      measured: false,
      origin: MeterOrigin.None,
      failures,
    };
  }
}

export function unmeasuredSample(
  accountId: AccountId,
  source: UsageSample["source"],
  now: Date,
): UsageSample {
  return {
    accountId,
    measuredAt: now.toISOString(),
    source,
    fiveHourPercent: null,
    fiveHourResetsAt: null,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
  };
}

/** Accounts with the same `accountHash` stay together (the first of the group does the measuring); the others stay alone. */
function groupByRealAccount(accounts: readonly AccountRecord[]): AccountRecord[][] {
  const groups: AccountRecord[][] = [];
  const byHash = new Map<string, AccountRecord[]>();
  for (const account of accounts) {
    if (account.accountHash === null) {
      groups.push([account]);
      continue;
    }
    const existing = byHash.get(account.accountHash);
    if (existing) existing.push(account);
    else {
      const group = [account];
      byHash.set(account.accountHash, group);
      groups.push(group);
    }
  }
  return groups;
}
