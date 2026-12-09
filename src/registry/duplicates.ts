import type { AccountRecord } from "../core/types.js";
import type { DuplicateGroup } from "./schema.js";

/** Agrupa contas com o mesmo `accountHash` (mesma conta real em pastas diferentes). Só devolve grupos de 2 ou mais. */
export function groupDuplicates(accounts: readonly AccountRecord[]): DuplicateGroup[] {
  const byHash = new Map<string, string[]>();
  for (const account of accounts) {
    if (account.accountHash === null) continue;
    const ids = byHash.get(account.accountHash) ?? [];
    ids.push(account.id);
    byHash.set(account.accountHash, ids);
  }
  return [...byHash.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([accountHash, accountIds]) => ({ accountHash, accountIds }));
}
