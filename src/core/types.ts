/**
 * Contrato compartilhado entre os módulos. Nenhum campo aqui carrega segredo:
 * token de acesso, token de renovação e e-mail completo NUNCA entram em tipos, logs ou arquivos do registro.
 */

/** Identificador estável e legível de uma conta no registro (ex.: "work-a", "personal"). */
export type AccountId = string;

/** Classe de uso da conta, usada pela política de pastas. */
export type AccountClass = "work" | "personal";

export interface AccountRecord {
  readonly id: AccountId;
  readonly label: string;
  /** Pasta CLAUDE_CONFIG_DIR da conta; null = slot padrão (~/.claude, sem variável). */
  readonly configDir: string | null;
  /** Primeiros 6 hex de SHA-256(accountUuid). Identifica "mesma conta real" sem expor o UUID. */
  readonly accountHash: string | null;
  readonly orgName: string | null;
  readonly orgType: string | null;
  /** Plano visto na credencial (ex.: "team", "pro", "max"), quando conhecido. */
  readonly plan: string | null;
  /** E-mail mascarado (a***@dominio), só para o dono reconhecer; nunca o completo. */
  readonly emailMasked: string | null;
  readonly hasExtraUsage: boolean | null;
  readonly class: AccountClass;
  /** true = existe cópia da credencial no cofre próprio do cca (necessário para troca a quente). */
  readonly vaulted: boolean;
}

export interface Registry {
  readonly version: 1;
  readonly accounts: readonly AccountRecord[];
}

/** Uso medido de uma conta em um instante. Percentuais 0..100; null = não medido. */
export interface UsageSample {
  readonly accountId: AccountId;
  readonly measuredAt: string; // ISO
  readonly source: "usage-command" | "rate-limit-header" | "statusline" | "fixture";
  readonly fiveHourPercent: number | null;
  readonly fiveHourResetsAt: string | null;
  readonly weeklyPercent: number | null;
  readonly weeklyResetsAt: string | null;
  /** true quando o limite já foi batido (bloqueada até o reset). */
  readonly blocked: boolean;
}

export interface Reservation {
  readonly accountId: AccountId;
  /** Quem reservou: "owner-session" (sessão do dono), "assistant" (turno do assistente), "launcher". */
  readonly holder: string;
  readonly reason: string;
  readonly expiresAt: string; // ISO
}

/** Resultado de escolher uma conta para uma pasta de trabalho. */
export interface Choice {
  readonly accountId: AccountId | null;
  /** Candidatas em ordem, com o motivo de cada exclusão/posição (texto para o dono, em português). */
  readonly ranking: readonly { accountId: AccountId; score: number; notes: readonly string[] }[];
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
}

/** Porta de cofre de segredos. Implementações: SecurityCliKeychain (real) e FileKeychain (laboratório). */
export interface KeychainPort {
  /** Lê o segredo; undefined se o item não existe. NUNCA logar o retorno. */
  read(service: string, account: string): Promise<string | undefined>;
  /** Cria ou atualiza o item. O segredo NUNCA vai em argv de processo. */
  write(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
  /** Existência sem ler o segredo. */
  exists(service: string, account: string): Promise<boolean>;
}

export interface ClockPort {
  now(): Date;
}

export const systemClock: ClockPort = { now: () => new Date() };
