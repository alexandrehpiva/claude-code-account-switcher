import type { AccountRecord } from "../core/types.js";
import { parseOauthIdentity, recordFromIdentity } from "./discover.js";
import type { RegistryStore } from "./store.js";

export const VaultRegistration = { Added: "added", Updated: "updated", Skipped: "skipped" } as const;
export type VaultRegistration = (typeof VaultRegistration)[keyof typeof VaultRegistration];

/**
 * Ensures that an account stored in the vault exists in the registry (no secret: hash, organization, masked email).
 * A new account is added without its own folder (`configDir` null = lives in the default slot or the vault) and with
 * the class derived from the organization; an already registered account only has its identity refreshed (id, label,
 * class and folder are the user's choices).
 * The vault state (`vaulted`) is NOT written here: it comes from `swap-state.json` (single source of truth).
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
