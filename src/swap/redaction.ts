import { isRecord, type OAuthAccount } from "./identity.js";

const MASK = "[redacted]";
const MINIMUM_SECRET_LENGTH = 4;

/** Values that must never appear in the journal, a message or output: every secret or identity value. */
export function collectSecrets(credential: string, oauthAccount: OAuthAccount | undefined): string[] {
  const secrets = new Set<string>([credential]);
  try {
    const parsed: unknown = JSON.parse(credential);
    const oauth = isRecord(parsed) ? parsed.claudeAiOauth : undefined;
    if (isRecord(oauth)) {
      for (const value of Object.values(oauth)) {
        if (typeof value === "string") {
          secrets.add(value);
        }
      }
    }
  } catch {
    // credential that is not JSON: the whole text is already in the list
  }
  if (oauthAccount !== undefined) {
    for (const key of ["emailAddress", "accountUuid", "organizationUuid", "displayName", "fullName"]) {
      const value = oauthAccount[key];
      if (typeof value === "string") {
        secrets.add(value);
      }
    }
  }
  return [...secrets].filter((secret) => secret.length >= MINIMUM_SECRET_LENGTH);
}

export class Redactor {
  private readonly secrets = new Set<string>();

  add(values: readonly string[]): void {
    for (const value of values) {
      if (value.length >= MINIMUM_SECRET_LENGTH) {
        this.secrets.add(value);
      }
    }
  }

  apply(text: string): string {
    let result = text;
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      result = result.split(secret).join(MASK);
    }
    return result;
  }
}
