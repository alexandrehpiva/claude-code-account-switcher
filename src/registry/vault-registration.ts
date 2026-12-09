import type { AccountRecord } from "../core/types.js";
import { parseOauthIdentity, recordFromIdentity } from "./discover.js";
import type { RegistryStore } from "./store.js";

export const VaultRegistration = { Added: "added", Updated: "updated", Skipped: "skipped" } as const;
export type VaultRegistration = (typeof VaultRegistration)[keyof typeof VaultRegistration];

/**
 * Garante que uma conta guardada no cofre exista no registro (sem segredo: hash, organização, e-mail mascarado).
 * Conta nova entra sem pasta própria (`configDir` nulo = vive no slot padrão ou no cofre) e com a classe derivada
 * da organização; conta já registrada só tem a identidade atualizada (id, rótulo, classe e pasta são do dono).
 * O estado de cofre (`vaulted`) NÃO é gravado aqui: vem do `swap-state.json` (fonte única).
 */
export async function registerVaultAccount(
  store: RegistryStore,
  input: { id: string; label: string | null; oauthAccount: unknown },
): Promise<VaultRegistration> {
  const identity = parseOauthIdentity(input.oauthAccount);
  if (identity === undefined) return VaultRegistration.Skipped;
  const current = await store.load();
  const found = recordFromIdentity(input.id, input.label ?? input.id, null, identity);
  const index = current.accounts.findIndex((account) => account.id === input.id);
  const accounts: AccountRecord[] = [...current.accounts];
  const existing = accounts[index];
  if (existing === undefined) {
    accounts.push(found);
    await store.save(accounts);
    return VaultRegistration.Added;
  }
  accounts[index] = {
    ...existing,
    accountHash: found.accountHash,
    orgName: found.orgName,
    orgType: found.orgType,
    emailMasked: found.emailMasked,
    hasExtraUsage: found.hasExtraUsage,
  };
  await store.save(accounts);
  return VaultRegistration.Updated;
}
