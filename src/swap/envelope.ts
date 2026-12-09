import { z } from "zod";
import { isRecord, type OAuthAccount } from "./identity.js";

/**
 * Conteúdo de um item do cofre próprio (`claude-accounts.<id>`): a credencial e a identidade da MESMA conta
 * juntas, num item só, para nunca existir cópia "híbrida" no cofre. Vive só no Keychain (ou no cofre de arquivo
 * de laboratório); nunca em arquivo de estado, diário ou log.
 */
const vaultEnvelopeSchema = z.object({
  version: z.literal(1),
  credential: z.string().min(1),
  oauthAccount: z.record(z.string(), z.unknown()),
  savedAt: z.string(),
});
export type VaultEnvelope = z.infer<typeof vaultEnvelopeSchema>;

/** Conteúdo de um item de backup de troca: o que havia no slot antes. */
const backupEnvelopeSchema = z.object({
  version: z.literal(1),
  slotCredential: z.string().nullable(),
  oauthAccount: z.record(z.string(), z.unknown()).nullable(),
  claudeJsonExisted: z.boolean(),
  savedAt: z.string(),
});
export type BackupEnvelope = z.infer<typeof backupEnvelopeSchema>;

export function encodeVaultEnvelope(credential: string, oauthAccount: OAuthAccount, savedAt: Date): string {
  return JSON.stringify({ version: 1, credential, oauthAccount, savedAt: savedAt.toISOString() });
}

export function decodeVaultEnvelope(text: string): VaultEnvelope {
  return vaultEnvelopeSchema.parse(JSON.parse(text));
}

export function encodeBackupEnvelope(
  slotCredential: string | undefined,
  oauthAccount: OAuthAccount | undefined,
  claudeJsonExisted: boolean,
  savedAt: Date,
): string {
  return JSON.stringify({
    version: 1,
    slotCredential: slotCredential ?? null,
    oauthAccount: oauthAccount ?? null,
    claudeJsonExisted,
    savedAt: savedAt.toISOString(),
  });
}

export function decodeBackupEnvelope(text: string): BackupEnvelope {
  return backupEnvelopeSchema.parse(JSON.parse(text));
}

/** A credencial do Claude Code é um JSON com o bloco `claudeAiOauth`. Confere a forma sem expor o conteúdo. */
export function looksLikeClaudeCredential(credential: string): boolean {
  try {
    const parsed: unknown = JSON.parse(credential);
    return isRecord(parsed) && isRecord(parsed.claudeAiOauth);
  } catch {
    return false;
  }
}
