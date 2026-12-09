import { createHash } from "node:crypto";

/** The `oauthAccount` block of ~/.claude.json. Contains e-mail and UUID: never leaves memory or the vault. */
export type OAuthAccount = Record<string, unknown>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** First 6 hex chars of SHA-256(accountUuid), as in the registry contract. */
export function accountHashOf(oauthAccount: OAuthAccount): string {
  const uuid = oauthAccount.accountUuid;
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new Error("oauthAccount has no accountUuid");
  }
  return createHash("sha256").update(uuid).digest("hex").slice(0, 6);
}

export function tryAccountHash(oauthAccount: OAuthAccount | undefined): string | undefined {
  if (oauthAccount === undefined) {
    return undefined;
  }
  try {
    return accountHashOf(oauthAccount);
  } catch {
    return undefined;
  }
}

/** Keychain item name for a configuration folder: suffix = first 8 hex chars of SHA-256(path). */
export function folderCredentialService(baseService: string, configDir: string | null): string {
  if (configDir === null) {
    return baseService;
  }
  return `${baseService}-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
}
