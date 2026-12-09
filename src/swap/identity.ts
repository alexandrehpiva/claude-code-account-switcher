import { createHash } from "node:crypto";

/** Bloco `oauthAccount` do ~/.claude.json. Contém e-mail e UUID: nunca sai da memória nem do cofre. */
export type OAuthAccount = Record<string, unknown>;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Primeiros 6 hex de SHA-256(accountUuid), como no contrato do registro. */
export function accountHashOf(oauthAccount: OAuthAccount): string {
  const uuid = oauthAccount.accountUuid;
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new Error("oauthAccount sem accountUuid");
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

/** Nome do item de Keychain de uma pasta de configuração: sufixo = 8 primeiros hex de SHA-256(caminho). E02/E09. */
export function folderCredentialService(baseService: string, configDir: string | null): string {
  if (configDir === null) {
    return baseService;
  }
  return `${baseService}-${createHash("sha256").update(configDir).digest("hex").slice(0, 8)}`;
}
