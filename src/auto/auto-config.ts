import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { accountClassSchema } from "../registry/schema.js";
import { UserFacingError } from "../registry/user-error.js";

export const DEFAULT_THRESHOLD_PERCENT = 90;
export const DEFAULT_MIN_MINUTES_BETWEEN_SWAPS = 30;
export const DEFAULT_RETURN_MARGIN_PERCENT = 20;
export const DEFAULT_PREFER_CLASS = "work";
/** Reset da janela de 5 h que prende a ativa a até isto (min): fica nela até perto do limite. */
export const DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES = 45;
/** Reset da semana que prende a ativa a até isto (h): fica nela até perto do limite. */
export const DEFAULT_NEAR_RESET_WEEK_HOURS = 12;
/** Com o reset próximo, até quanto (em %) segue na ativa. */
export const DEFAULT_NEAR_RESET_CEILING_PERCENT = 98;
/** Candidata com folga abaixo disto (em %) não entra. */
export const DEFAULT_MIN_CANDIDATE_SLACK_PERCENT = 5;
/** Horizonte da projeção de consumo (min): cobre a idade da medição e a próxima rodada. */
export const DEFAULT_PROJECTION_HORIZON_MINUTES = 10;
/** Quanto do histórico (min) entra no cálculo do ritmo de consumo. */
export const DEFAULT_PROJECTION_LOOKBACK_MINUTES = 30;
/** Colheita: semana de outra conta resetando em até isto (h) faz valer gastar a sobra dela antes. */
export const DEFAULT_HARVEST_WEEK_HOURS = 12;
/** Colheita: sobra mínima (em %) da semana que vai resetar para valer as duas trocas. */
export const DEFAULT_HARVEST_MIN_SLACK_PERCENT = 5;
const MAX_PERCENT = 100;

/** Programa de aviso: argv (sem shell); o texto vai pelo stdin. Ex.: ["wa","send","text","<numero>","-"]. */
const notifySchema = z.strictObject({ command: z.array(z.string().min(1)).min(1) });

export const autoConfigSchema = z.strictObject({
  version: z.literal(1),
  /** Chave geral: false desliga a troca automática (o arquivo e os parâmetros ficam). */
  enabled: z.boolean(),
  /** true = o dono autorizou trocar o slot real sem estar presente. */
  unattended: z.boolean(),
  /** Quem autorizou, em texto livre (registro; nunca segredo). */
  authorizedBy: z.string().nullable(),
  authorizedAt: z.iso.datetime({ offset: true }).nullable(),
  thresholdPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_THRESHOLD_PERCENT),
  minMinutesBetweenSwaps: z.number().min(0).default(DEFAULT_MIN_MINUTES_BETWEEN_SWAPS),
  preferClass: accountClassSchema.default(DEFAULT_PREFER_CLASS),
  returnMarginPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_RETURN_MARGIN_PERCENT),
  notify: notifySchema.nullable().default(null),
  nearResetFiveHourMinutes: z.number().min(0).default(DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES),
  nearResetWeekHours: z.number().min(0).default(DEFAULT_NEAR_RESET_WEEK_HOURS),
  nearResetCeilingPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_NEAR_RESET_CEILING_PERCENT),
  minCandidateSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_MIN_CANDIDATE_SLACK_PERCENT),
  projectionHorizonMinutes: z.number().min(0).default(DEFAULT_PROJECTION_HORIZON_MINUTES),
  projectionLookbackMinutes: z.number().min(0).default(DEFAULT_PROJECTION_LOOKBACK_MINUTES),
  harvestWeekHours: z.number().min(0).default(DEFAULT_HARVEST_WEEK_HOURS),
  harvestMinSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_HARVEST_MIN_SLACK_PERCENT),
});
export type AutoConfig = z.infer<typeof autoConfigSchema>;

export function defaultAutoConfig(): AutoConfig {
  return autoConfigSchema.parse({
    version: 1,
    enabled: false,
    unattended: false,
    authorizedBy: null,
    authorizedAt: null,
  });
}

/** A troca automática sem o dono só vale com as duas chaves ligadas. */
export function isUnattendedAllowed(config: AutoConfig | null): config is AutoConfig {
  if (config === null) return false;
  return config.enabled && config.unattended;
}

/** `auto.json` (0600, escrita atômica). Arquivo ausente = nada autorizado. */
export class AutoConfigStore {
  constructor(private readonly file: string) {}

  async load(): Promise<AutoConfig | null> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new UserFacingError("O auto.json não é um JSON válido. Não mexi nele.");
    }
    if (raw === undefined) return null;
    const parsed = autoConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(raiz)")
        .join(", ");
      throw new UserFacingError(`O auto.json tem formato inesperado (campos: ${where}). Não mexi nele.`);
    }
    return parsed.data;
  }

  async save(config: AutoConfig): Promise<void> {
    await writeJsonAtomic(this.file, autoConfigSchema.parse(config));
  }
}
