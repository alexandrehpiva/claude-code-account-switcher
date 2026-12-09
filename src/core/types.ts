/**
 * Contract shared between modules. No field here carries a secret:
 * access tokens, refresh tokens and full e-mail addresses NEVER appear in types, logs or registry files.
 */

/** Stable, readable identifier of an account in the registry (e.g. "work-a", "personal"). */
export type AccountId = string;

/** Usage class of the account, used by the folder policy. */
export type AccountClass = "work" | "personal";

export interface AccountRecord {
  readonly id: AccountId;
  readonly label: string;
  /** The account's CLAUDE_CONFIG_DIR folder; null = default slot (~/.claude, no variable). */
  readonly configDir: string | null;
  /** First 6 hex chars of SHA-256(accountUuid). Identifies "same real account" without exposing the UUID. */
  readonly accountHash: string | null;
  readonly orgName: string | null;
  readonly orgType: string | null;
  /** Plan seen in the credential (e.g. "team", "pro", "max"), when known. */
  readonly plan: string | null;
  /** Masked e-mail (a***@domain), only so you can recognize the account; never the full address. */
  readonly emailMasked: string | null;
  readonly hasExtraUsage: boolean | null;
  readonly class: AccountClass;
  /** true = a copy of the credential exists in cca's own vault (required for hot swap). */
  readonly vaulted: boolean;
}

export interface Registry {
  readonly version: 1;
  readonly accounts: readonly AccountRecord[];
}

/** Measured usage of an account at one instant. Percentages 0..100; null = not measured. */
export interface UsageSample {
  readonly accountId: AccountId;
  readonly measuredAt: string; // ISO
  readonly source: "usage-command" | "rate-limit-header" | "statusline" | "fixture";
  readonly fiveHourPercent: number | null;
  readonly fiveHourResetsAt: string | null;
  readonly weeklyPercent: number | null;
  readonly weeklyResetsAt: string | null;
  /** true when the limit has already been hit (blocked until reset). */
  readonly blocked: boolean;
}

export interface Reservation {
  readonly accountId: AccountId;
  /** Who reserved: "owner-session" (your own interactive session), "assistant" (an assistant turn), "launcher". */
  readonly holder: string;
  readonly reason: string;
  readonly expiresAt: string; // ISO
}

/** Result of choosing an account for a working folder. */
export interface Choice {
  readonly accountId: AccountId | null;
  /** Candidates in order, with the reason for each exclusion/position (human-readable text). */
  readonly ranking: readonly { accountId: AccountId; score: number; notes: readonly string[] }[];
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
}

/** Secret vault port. Implementations: SecurityCliKeychain (real) and FileKeychain (lab/sandbox). */
export interface KeychainPort {
  /** Reads the secret; undefined if the item does not exist. NEVER log the return value. */
  read(service: string, account: string): Promise<string | undefined>;
  /** Creates or updates the item. The secret NEVER goes in process argv. */
  write(service: string, account: string, secret: string): Promise<void>;
  delete(service: string, account: string): Promise<void>;
  /** Existence check without reading the secret. */
  exists(service: string, account: string): Promise<boolean>;
}

export interface ClockPort {
  now(): Date;
}

export const systemClock: ClockPort = { now: () => new Date() };
