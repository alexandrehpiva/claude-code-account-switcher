import { z } from "zod";
import type { AccountId, UsageSample } from "../core/types.js";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";

/** Pontos mais velhos que isto (ms) são podados. */
export const HISTORY_RETENTION_MS = 6 * 60 * 60_000;
/** Máximo de medições guardadas por conta. */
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
 * Histórico curto de medições por conta (`usage-history.json`, 0600), para a projeção de consumo da troca
 * automática. Só ids, horários e percentuais (UsageSample não carrega segredo). Arquivo ausente ou ilegível
 * equivale a vazio: o histórico nunca derruba o job.
 */
export class UsageHistoryStore {
  constructor(private readonly file: string) {}

  /** Medições por conta, da mais antiga para a mais nova. */
  async load(): Promise<Map<AccountId, UsageSample[]>> {
    const file = await this.read();
    return new Map(
      Object.entries(file.entries).map(([accountId, samples]) => [accountId, sortedByTime(samples)]),
    );
  }

  /** Acrescenta as medições (sem repetir conta + horário), poda o que passou de 6 h e limita a 100 por conta. */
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
