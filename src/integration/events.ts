import { appendFile, chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { AccountId } from "../core/types.js";

/** Tipos de evento gravados em `events.jsonl`. O assistente do WhatsApp lê o arquivo; não há acoplamento com o daemon. */
export const EventType = {
  AutoDecision: "auto.decision",
  AutoSwap: "auto.swap",
  /** Aviso no WhatsApp após uma troca automática (enviado, falhou ou sem destino configurado). */
  AutoNotify: "auto.notify",
} as const;
export type EventType = (typeof EventType)[keyof typeof EventType];

/**
 * Evento de uma decisão automática. Só ids de conta, números e texto gerado pelo cca: nunca token, e-mail,
 * UUID nem conteúdo de credencial. O formato é estável (versão 1); campos novos entram sempre como opcionais.
 */
export interface CcaEvent {
  readonly version: 1;
  readonly at: string; // ISO
  readonly type: EventType;
  /** Ação decidida (`keep`, `swap`, `undecided`) ou resultado da troca (`committed`, `refused`...). */
  readonly action: string;
  /** Código curto do motivo (estável, em inglês). */
  readonly reason: string;
  readonly from: AccountId | null;
  readonly to: AccountId | null;
  readonly folder: string;
  readonly thresholdPercent: number;
  readonly fiveHourPercent: number | null;
  readonly blocked: boolean;
  /** true = a troca foi realmente pedida (`--apply`). */
  readonly applied: boolean;
  /** Frase em português, pronta para o dono. */
  readonly message: string;
  readonly journalId?: string | null;
  /** Pior janela (maior entre 5 h e semana; bloqueada = 100) da conta de saída, na troca automática sem o dono. */
  readonly worstPercent?: number | null;
  /** true = veio de `cca auto --apply --unattended`. */
  readonly unattended?: boolean;
}

/** Arquivo de eventos JSONL (uma linha por evento), só acrescenta, modo 0600. */
export class EventLog {
  constructor(private readonly file: string) {}

  async append(event: CcaEvent): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await appendFile(this.file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
    await chmod(this.file, 0o600);
  }
}

/** Evento do vigia (`cca guard`). Mesmo arquivo `events.jsonl`; sem segredo (só versões, motivos e texto do cca). */
export interface GuardEvent {
  readonly version: 1;
  readonly at: string; // ISO
  /** `guard.check`, `guard.pause`, `guard.resume`, `guard.heal` ou `guard.notify`. */
  readonly type: string;
  /** Resultado curto (`ok`, `failed`, `paused`, `sent`...). */
  readonly action: string;
  /** Código curto do motivo (estável, em inglês), quando houver. */
  readonly reason?: string | null;
  /** Versão do Claude Code envolvida, quando houver. */
  readonly claudeVersion?: string | null;
  readonly message: string;
}

export async function appendGuardEvent(file: string, event: GuardEvent): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
  await chmod(file, 0o600);
}
