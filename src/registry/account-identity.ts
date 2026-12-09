import { createHash } from "node:crypto";
import type { AccountClass } from "../core/types.js";

const ACCOUNT_HASH_LENGTH = 6;

/** Tipos de organização que indicam conta de trabalho. Qualquer outro valor cai em "personal" (lado seguro). */
const WORK_ORG_TYPES: ReadonlySet<string> = new Set([
  "claude_team",
  "claude_enterprise",
  "team",
  "enterprise",
]);

/** Primeiros 6 hex de SHA-256(accountUuid): identifica "mesma conta real" sem guardar o UUID. */
export function hashAccountUuid(accountUuid: string): string {
  return createHash("sha256").update(accountUuid).digest("hex").slice(0, ACCOUNT_HASH_LENGTH);
}

/** `user@example.com` vira `u***@example.com`. Sem arroba, não há o que mostrar: devolve null. */
export function maskEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return null;
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/**
 * Classe sugerida pela organização. Errar para "personal" é o lado seguro: a política de pastas de trabalho só
 * aceita "work", então uma conta de trabalho mal classificada fica de fora (visível), nunca uma pessoal dentro.
 */
export function classifyOrganization(orgType: string | null): AccountClass {
  return orgType !== null && WORK_ORG_TYPES.has(orgType.toLowerCase()) ? "work" : "personal";
}
