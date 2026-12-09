import { z } from "zod";
import type { AccountId } from "../core/types.js";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { SwapOutcome } from "../swap/constants.js";
import { type HarvestState, type UnattendedDecision, UnattendedReason } from "./unattended-decision.js";

const autoStateSchema = z.strictObject({
  version: z.literal(1),
  /** Quando a última troca automática terminou. */
  lastSwapAt: z.iso.datetime({ offset: true }).nullable(),
  /** Situação "sem candidata" já avisada (conjunto de contas + horário de volta). */
  noCandidateKey: z.string().nullable(),
  /** Falha de troca já avisada (de -> para). */
  failureKey: z.string().nullable(),
  /** Colheita em andamento: conta colhida, conta de origem e reset da semana colhida. Arquivo antigo = nenhuma. */
  harvest: z
    .strictObject({
      harvestedAccountId: z.string().min(1),
      returnToAccountId: z.string().min(1),
      weekResetsAt: z.iso.datetime({ offset: true }),
    })
    .nullable()
    .default(null),
  /** Troca recusada por escrita recente no slot em rodadas seguidas (de -> para, rodadas, se já avisou). */
  refusal: z
    .strictObject({
      key: z.string().min(1),
      rounds: z.number().int().min(1),
      notified: z.boolean(),
    })
    .nullable()
    .default(null),
});
export type AutoState = z.infer<typeof autoStateSchema>;
/** O que se pode gravar: os campos novos são opcionais (valem null), como no arquivo antigo. */
export type AutoStateInput = z.input<typeof autoStateSchema>;

export function emptyAutoState(): AutoState {
  return {
    version: 1,
    lastSwapAt: null,
    noCandidateKey: null,
    failureKey: null,
    harvest: null,
    refusal: null,
  };
}

/**
 * Colheita depois desta rodada. Troca `committed` por `harvest-expiring` abre a colheita (reset da semana
 * colhida = expiração da folga do destino no ranking; sem ele, nenhuma colheita). Qualquer outra troca
 * `committed` encerra. Sem troca, a colheita só segue se a conta colhida ainda é a ativa.
 */
export function nextHarvestState(
  current: HarvestState | null,
  decision: UnattendedDecision,
  outcome: string | null,
  activeAfter: AccountId | null,
): HarvestState | null {
  if (outcome === SwapOutcome.Committed) {
    if (decision.reason !== UnattendedReason.HarvestExpiring) return null;
    if (decision.to === null || decision.from === null) return null;
    const entry = decision.ranking.find((candidate) => candidate.accountId === decision.to);
    if (entry === undefined || entry.slackExpiresAt === null) return null;
    return {
      harvestedAccountId: decision.to,
      returnToAccountId: decision.from,
      weekResetsAt: entry.slackExpiresAt.toISOString(),
    };
  }
  if (current !== null && current.harvestedAccountId === activeAfter) return current;
  return null;
}

/** Memória da troca automática (`auto-state.json`). Arquivo ilegível equivale a vazio: só custa um aviso repetido. */
export class AutoStateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<AutoState> {
    try {
      const parsed = autoStateSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : emptyAutoState();
    } catch {
      return emptyAutoState();
    }
  }

  async save(state: AutoStateInput): Promise<void> {
    await writeJsonAtomic(this.file, autoStateSchema.parse(state));
  }
}
