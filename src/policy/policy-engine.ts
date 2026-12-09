import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AccountRecord } from "../core/types.js";
import { matchesPathGlob } from "./glob.js";
import type { Allowed, Policy } from "./schema.js";

export interface PolicyVerdict {
  readonly allowed: boolean;
  /** Frase em português para o dono. */
  readonly reason: string;
  /** Glob da regra que decidiu; null = valeu o padrão (`defaultAllowed`). */
  readonly matchedGlob: string | null;
}

/** Decide se a conta pode ser usada na pasta de trabalho. Pura: sem disco, sem relógio. */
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
  const scope = rule ? `a regra "${rule.glob}"` : "a regra padrão";
  if (permitted) {
    return {
      allowed: true,
      reason: `Pode: ${scope} aceita a conta ${account.id}.`,
      matchedGlob: rule?.glob ?? null,
    };
  }
  return {
    allowed: false,
    reason: `Não pode: ${scope} não aceita a conta ${account.id} (${describeAllowed(allowed)}).`,
    matchedGlob: rule?.glob ?? null,
  };
}

export function isPermitted(allowed: Allowed, account: AccountRecord): boolean {
  return allowed.classes.includes(account.class) || allowed.ids.includes(account.id);
}

function describeAllowed(allowed: Allowed): string {
  const parts: string[] = [];
  if (allowed.classes.length > 0) parts.push(`classes: ${allowed.classes.join(", ")}`);
  if (allowed.ids.length > 0) parts.push(`contas: ${allowed.ids.join(", ")}`);
  return parts.length > 0 ? `aceita ${parts.join("; ")}` : "não aceita nenhuma conta";
}

function expandHome(glob: string, userHome: string): string {
  if (glob === "~") return userHome;
  return glob.startsWith("~/") ? join(userHome, glob.slice(2)) : glob;
}
