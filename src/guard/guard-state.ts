import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { BinarySource, CheckFailure, PauseReason } from "./constants.js";

const isoSchema = z.iso.datetime({ offset: true });

const verifiedSchema = z.strictObject({
  at: isoSchema,
  ok: z.boolean(),
  source: z.enum([BinarySource.Path, BinarySource.Extension]),
  /** Preenchido quando `ok` é false. */
  failure: z.enum([CheckFailure.MarkMissing, CheckFailure.LabFailed, CheckFailure.Unreadable]).nullable(),
  /** Texto curto e sem segredo: marcas ausentes ou fim da saída do laboratório. */
  diagnostic: z.string().nullable(),
});
export type VerifiedVersion = z.infer<typeof verifiedSchema>;

const pauseSchema = z.strictObject({
  at: isoSchema,
  /** Versão do Claude Code ligada à pausa; null quando nenhuma versão foi checada ainda. */
  version: z.string().nullable(),
  reason: z.enum([
    PauseReason.MarkMissing,
    PauseReason.LabFailed,
    PauseReason.Unreadable,
    PauseReason.IncoherentSlot,
  ]),
  detail: z.string(),
});
export type GuardPause = z.infer<typeof pauseSchema>;

const lastCheckSchema = z.strictObject({
  at: isoSchema,
  /** true = todas as versões instaladas passaram. */
  ok: z.boolean(),
  versions: z.array(z.string()),
});
export type LastCheck = z.infer<typeof lastCheckSchema>;

const healDeferredSchema = z.strictObject({
  at: isoSchema,
  /** Por que a autocorreção não pôde começar (e por isso a tentativa da versão NÃO foi gasta). */
  reason: z.literal("no-account"),
});
export type HealDeferred = z.infer<typeof healDeferredSchema>;

export const guardStateSchema = z.strictObject({
  version: z.literal(1),
  verified: z.record(z.string(), verifiedSchema),
  paused: pauseSchema.nullable(),
  lastCheck: lastCheckSchema.nullable(),
  /** Chaves `<versão>|<motivo>` já avisadas no WhatsApp. */
  notified: z.array(z.string()),
  /** Versões cuja autocorreção já foi disparada (uma vez por versão). */
  healed: z.array(z.string()),
  /** Versões cuja autocorreção esperou por falta de conta Claude com folga; a tentativa só é gasta ao lançar. */
  healDeferred: z.record(z.string(), healDeferredSchema).optional(),
});
export type GuardState = z.infer<typeof guardStateSchema>;

export function emptyGuardState(): GuardState {
  return { version: 1, verified: {}, paused: null, lastCheck: null, notified: [], healed: [] };
}

export function notifyKey(version: string | null, reason: string): string {
  return `${version ?? "-"}|${reason}`;
}

/**
 * `guard.json` (0600, escrita atômica). Arquivo ilegível equivale a vazio: custa uma nova verificação e,
 * no pior caso, um aviso repetido; nunca derruba a troca automática nem o vigia.
 */
export class GuardStateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<GuardState> {
    try {
      const parsed = guardStateSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : emptyGuardState();
    } catch {
      return emptyGuardState();
    }
  }

  async save(state: GuardState): Promise<void> {
    await writeJsonAtomic(this.file, guardStateSchema.parse(state));
  }
}
