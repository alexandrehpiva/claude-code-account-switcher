import { createHash } from "node:crypto";
import type { AccountClass } from "../core/types.js";

const ACCOUNT_HASH_LENGTH = 6;

/** Organization types that indicate a work account. Any other value falls back to "personal" (the safe side). */
const WORK_ORG_TYPES: ReadonlySet<string> = new Set([
  "claude_team",
  "claude_enterprise",
  "team",
  "enterprise",
]);

/** First 6 hex characters of SHA-256(accountUuid): identifies the "same real account" without storing the UUID. */
export function hashAccountUuid(accountUuid: string): string {
  return createHash("sha256").update(accountUuid).digest("hex").slice(0, ACCOUNT_HASH_LENGTH);
}

/** `user@example.com` becomes `u***@example.com`. Without an at sign there is nothing to show: returns null. */
export function maskEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return null;
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/**
 * Class suggested by the organization. Erring toward "personal" is the safe side: the work-folder policy only
 * accepts "work", so a misclassified work account is left out (visibly), never a personal one let in.
 */
export function classifyOrganization(orgType: string | null): AccountClass {
  return orgType !== null && WORK_ORG_TYPES.has(orgType.toLowerCase()) ? "work" : "personal";
}
