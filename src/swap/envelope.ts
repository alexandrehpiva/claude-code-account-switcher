import { z } from "zod";
import { isRecord, type OAuthAccount } from "./identity.js";

/**
 * Content of an item in cca's own vault (`claude-accounts.<id>`): the credential and the identity of the SAME
 * account together in a single item, so a "hybrid" copy can never exist in the vault. It lives only in the Keychain
 * (or the lab file vault); never in a state file, journal or log.
 */
const vaultEnvelopeSchema = z.object({
  version: z.literal(1),
  credential: z.string().min(1),
  oauthAccount: z.record(z.string(), z.unknown()),
  savedAt: z.string(),
});
export type VaultEnvelope = z.infer<typeof vaultEnvelopeSchema>;

/** Content of a swap backup item: what the slot held before the swap. */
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

/** A Claude Code credential is JSON with a `claudeAiOauth` block. Checks the shape without exposing the content. */
export function looksLikeClaudeCredential(credential: string): boolean {
  try {
    const parsed: unknown = JSON.parse(credential);
    return isRecord(parsed) && isRecord(parsed.claudeAiOauth);
  } catch {
    return false;
  }
}

/** The refresh token of a Claude Code credential, or undefined when the credential does not have the expected shape. */
export function refreshTokenOf(credential: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(credential);
    if (isRecord(parsed) && isRecord(parsed.claudeAiOauth)) {
      const token = parsed.claudeAiOauth.refreshToken;
      return typeof token === "string" ? token : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
