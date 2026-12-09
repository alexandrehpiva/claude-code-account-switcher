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

/** Leitura de uso de uma conta. `measured` = false significa "não medido" (nunca uma exceção). */
export interface MeterReading {
  readonly accountId: AccountId;
  readonly sample: UsageSample;
  readonly measured: boolean;
  readonly origin: MeterOrigin;
  /** Falhas de fonte em texto seguro para o dono (sem saída de processo). */
  readonly failures: readonly string[];
}

export interface UsageMeterOptions {
  readonly sources: readonly UsageSource[];
  readonly cache: UsageCache;
  readonly clock: ClockPort;
}

export interface MeasureOptions {
  /** false = só cache e fontes de arquivo; nunca roda `claude`. */
  readonly live: boolean;
  /** true = ignora o cache e mede de novo (usado quando o limite acaba de aparecer). */
  readonly fresh?: boolean;
}

/**
 * Mede o uso das contas: cache com TTL, depois as fontes na ordem dada (as que rodam processo só com `live`).
 * Contas duplicadas (mesmo `accountHash`) são medidas uma vez e a amostra vale para o grupo.
 * Falha de fonte vira amostra "não medido"; o medidor nunca lança por causa de uma fonte.
 */
export class UsageMeter {
  constructor(private readonly options: UsageMeterOptions) {}

  async measure(accounts: readonly AccountRecord[], options: MeasureOptions): Promise<MeterReading[]> {
    const cached = options.fresh === true ? new Map() : await this.options.cache.fresh();
    const groups = groupByRealAccount(accounts);
    const results = new Map<AccountId, MeterReading>();

    await Promise.all(
      groups.map(async (group) => {
        // Conta só no cofre (sem pasta) não é medível por processo: tenta primeiro quem tem pasta própria e segue
        // para o próximo do grupo até um medir. Todos são a mesma conta real, então qualquer medida vale para o grupo.
        const ordered = [...group].sort(
          (a, b) => Number(a.configDir === null) - Number(b.configDir === null),
        );
        let reading: MeterReading | undefined;
        for (const member of ordered) {
          reading = await this.measureOne(member, options, cached.get(member.id));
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
      await this.options.cache.store(fresh);
    } catch {
      // Gravar o cache é otimização: falhar aqui não pode derrubar o status.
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
          `${source.kind}: ${error instanceof UsageSourceError ? error.message : "falha ao ler a fonte"}`,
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

/** Contas com o mesmo `accountHash` ficam juntas (o primeiro do grupo é quem mede); as demais ficam sozinhas. */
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
