import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AccountRecord } from "../core/types.js";
import { matchesPathGlob } from "./glob.js";
import type { Allowed, Policy } from "./schema.js";

export interface PolicyVerdict {
  readonly allowed: boolean;
  /** Sentence explaining the decision, ready to show to the user. */
  readonly reason: string;
  /** Glob of the rule that decided; null = the default (`defaultAllowed`) applied. */
  readonly matchedGlob: string | null;
}

/** Decides whether the account may be used in the working folder. Pure: no disk, no clock. */
export function checkFolderPolicy(
  policy: Policy,
  folder: string,
  account: AccountRecord,
  userHome: string = homedir(),
): PolicyVerdict {
  const normalized = resolve(folder);
  const rule = policy.folderRules.find((candidate) =>
    matchesPathGlob(expandHome(candidate.glob, userHome), normalized),
  );
  const allowed = rule ? rule.allowed : policy.defaultAllowed;
  const permitted = isPermitted(allowed, account);
  const scope = rule ? `the rule "${rule.glob}"` : "the default rule";
  if (permitted) {
    return {
      allowed: true,
      reason: `Allowed: ${scope} accepts account ${account.id}.`,
      matchedGlob: rule?.glob ?? null,
    };
  }
  return {
    allowed: false,
    reason: `Not allowed: ${scope} does not accept account ${account.id} (${describeAllowed(allowed)}).`,
    matchedGlob: rule?.glob ?? null,
  };
}

export function isPermitted(allowed: Allowed, account: AccountRecord): boolean {
  return allowed.classes.includes(account.class) || allowed.ids.includes(account.id);
}

function describeAllowed(allowed: Allowed): string {
  const parts: string[] = [];
  if (allowed.classes.length > 0) parts.push(`classes: ${allowed.classes.join(", ")}`);
  if (allowed.ids.length > 0) parts.push(`accounts: ${allowed.ids.join(", ")}`);
  return parts.length > 0 ? `accepts ${parts.join("; ")}` : "accepts no account";
}

function expandHome(glob: string, userHome: string): string {
  if (glob === "~") return userHome;
  return glob.startsWith("~/") ? join(userHome, glob.slice(2)) : glob;
}
