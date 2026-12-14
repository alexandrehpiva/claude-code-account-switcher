import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, KeychainPort } from "../core/types.js";
import { readOauthAccount } from "./claude-json.js";
import {
  BACKUP_SERVICE_PREFIX,
  SLOT_SERVICE,
  SourceKind,
  type SourceKindName,
  VAULT_SERVICE_PREFIX,
  VaultState,
} from "./constants.js";
import {
  decodeVaultEnvelope,
  encodeVaultEnvelope,
  looksLikeClaudeCredential,
  type VaultEnvelope,
} from "./envelope.js";
import { SwapRefusalCode, SwapRefusedError } from "./errors.js";
import { accountHashOf, folderCredentialService, type OAuthAccount } from "./identity.js";
import { collectSecrets, Redactor } from "./redaction.js";
import type { AccountVaultState, SwapState, SwapStateStore } from "./state-store.js";

const ID_EXTRA_CHARACTERS = "-_";

/** Refusal text for importing from a folder that stays live somewhere else. */
export const SHARED_OWNER_REFUSAL =
  'importing from a folder would leave the same refresh token live in two places (the folder and the vault); the first refresh on one side invalidates the other and forces a new login. Recommended: "cca vault login <id>", which does an independent login. Only use --allow-shared-owner if the source folder will never be used again. Nothing was copied';

/** Account id: lowercase letters, digits, `-` and `_` (no dot: never collides with `claude-accounts.backup.*`). */
export function assertValidAccountId(id: AccountId): void {
  let valid = id.length > 0 && id.length <= 40;
  for (const character of id) {
    const isLower = character >= "a" && character <= "z";
    const isDigit = character >= "0" && character <= "9";
    if (!isLower && !isDigit && !ID_EXTRA_CHARACTERS.includes(character)) {
      valid = false;
    }
  }
  if (!valid) {
    throw new SwapRefusedError(
      "invalid account id: use lowercase letters, digits, '-' and '_' (up to 40 characters)",
    );
  }
}

export function vaultService(id: AccountId): string {
  return `${VAULT_SERVICE_PREFIX}${id}`;
}

export function backupService(journalId: string): string {
  return `${BACKUP_SERVICE_PREFIX}${journalId}`;
}

export type ImportSource =
  | { kind: typeof SourceKind.Slot }
  | { kind: typeof SourceKind.Folder; path: string };

export interface VaultDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly clock: ClockPort;
  readonly stateStore: SwapStateStore;
  readonly slotService?: string;
  readonly slotClaudeJson?: string;
  /**
   * Runs `work` while holding the exclusive swap lock. Given by the swapper, so that changes to the vault's state
   * file made outside a swap (`remove`, `setLabel`) never interleave with a swap that is writing it.
   */
  readonly withLock?: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface ImportOptions {
  /**
   * Allows importing from a folder that another live holder still uses (e.g. an assistant's folder). Refused by
   * default: copying the credential leaves the same refresh token live in two places, and the first refresh
   * invalidates the other.
   */
  readonly allowSharedOwner?: boolean;
}

export interface ImportResult {
  readonly id: AccountId;
  readonly accountHash: string;
  readonly source: SourceKindName;
  readonly warnings: readonly string[];
}

/** cca's own vault: `claude-accounts.<id>` items holding the credential + identity of the same account. */
export class Vault {
  constructor(private readonly deps: VaultDeps) {}

  loadState(): Promise<SwapState> {
    return this.deps.stateStore.load();
  }

  async has(id: AccountId): Promise<boolean> {
    return this.deps.keychain.exists(vaultService(id), this.deps.keychainAccount);
  }

  async get(id: AccountId): Promise<VaultEnvelope> {
    const text = await this.deps.keychain.read(vaultService(id), this.deps.keychainAccount);
    if (text === undefined) {
      throw new SwapRefusedError(
        `account ${id} is not in the vault; run "cca vault import ${id} --from <folder|slot>"`,
        SwapRefusalCode.NoLogin,
      );
    }
    try {
      return decodeVaultEnvelope(text);
    } catch {
      throw new SwapRefusedError(`the vault item for account ${id} is in a format I do not recognize`);
    }
  }

  async put(id: AccountId, credential: string, oauthAccount: OAuthAccount): Promise<void> {
    const encoded = encodeVaultEnvelope(credential, oauthAccount, this.deps.clock.now());
    await this.deps.keychain.write(vaultService(id), this.deps.keychainAccount, encoded);
    const stored = await this.deps.keychain.read(vaultService(id), this.deps.keychainAccount);
    if (stored !== encoded) {
      throw new Error(`the readback of the vault item for account ${id} does not match`);
    }
  }

  /**
   * Copies an account's current credential into the vault. It reads the source item: a user-run command, never
   * run by tests against the real Keychain. Importing from the slot leaves the account live in the slot (the vault
   * copy is an obsolete backup); importing from a folder leaves the account live in both places (duplicate-holder
   * warning).
   */
  async import(
    id: AccountId,
    source: ImportSource,
    label: string | null,
    options: ImportOptions = {},
  ): Promise<ImportResult> {
    assertValidAccountId(id);
    if (source.kind === SourceKind.Folder && options.allowSharedOwner !== true) {
      throw new SwapRefusedError(SHARED_OWNER_REFUSAL);
    }
    const configDir = source.kind === SourceKind.Slot ? null : source.path;
    const service = folderCredentialService(this.deps.slotService ?? SLOT_SERVICE, configDir);
    const jsonPath =
      source.kind === SourceKind.Slot
        ? (this.deps.slotClaudeJson ?? this.deps.paths.defaultClaudeJson)
        : join(source.path, ".claude.json");

    let credential = await this.deps.keychain.read(service, this.deps.keychainAccount);
    if (credential === undefined && source.kind === SourceKind.Folder) {
      credential = await readCredentialsFile(join(source.path, CREDENTIALS_FILE_NAME));
    }
    if (credential === undefined) {
      throw new SwapRefusedError("no credential found at the given source; nothing was copied");
    }
    if (!looksLikeClaudeCredential(credential)) {
      throw new SwapRefusedError(
        "the source item does not have the shape of a Claude Code credential; nothing was copied",
      );
    }
    const identity = (await readOauthAccount(jsonPath)).oauthAccount;
    if (identity === undefined) {
      throw new SwapRefusedError("the source has no oauthAccount (not logged in); nothing was copied");
    }
    const hash = accountHashOf(identity);

    const state = await this.deps.stateStore.load();
    const duplicate = Object.entries(state.accounts).find(
      ([otherId, entry]) => entry.accountHash === hash && otherId !== id,
    );
    if (duplicate !== undefined) {
      throw new SwapRefusedError(
        `this real account is already in the vault as ${duplicate[0]}; an account has a single id (one live holder per account)`,
      );
    }

    await this.put(id, credential, identity);
    const warnings: string[] = [];
    const now = this.deps.clock.now().toISOString();
    const entry: AccountVaultState = {
      state: source.kind === SourceKind.Slot ? VaultState.Active : VaultState.Parked,
      accountHash: hash,
      vaultObsolete: source.kind === SourceKind.Slot,
      label,
      source: source.kind,
      sourceFolder: source.kind === SourceKind.Folder ? source.path : null,
      updatedAt: now,
    };
    const next: SwapState = { ...state, accounts: { ...state.accounts, [id]: entry } };
    if (source.kind === SourceKind.Slot) {
      const previous = state.activeAccountId;
      if (previous !== null && previous !== id && next.accounts[previous] !== undefined) {
        warnings.push(
          `account ${previous} was marked active and was replaced outside cca; its vault copy may be stale`,
        );
        next.accounts[previous] = {
          ...(next.accounts[previous] as AccountVaultState),
          state: VaultState.Parked,
          vaultObsolete: true,
          updatedAt: now,
        };
      }
      next.activeAccountId = id;
    } else {
      warnings.push(
        "the source folder still holds the same credential: use the account in one place at a time (one live holder per account), otherwise a refresh on one side invalidates the other",
      );
    }
    await this.deps.stateStore.save(next);

    const redactor = new Redactor();
    redactor.add(collectSecrets(credential, identity));
    return {
      id,
      accountHash: hash,
      source: source.kind,
      warnings: warnings.map((text) => redactor.apply(text)),
    };
  }

  /**
   * The refusals of `recordLogin`, without writing anything: so an app can fail early (before asking the owner for a
   * second login) when the login cannot be stored. Reusing an id requires `replace` and the same real account; the
   * same real account under another id is refused.
   */
  async checkLogin(
    id: AccountId,
    identity: OAuthAccount,
    replace: boolean,
  ): Promise<{ state: SwapState; existing: AccountVaultState | undefined; hash: string }> {
    assertValidAccountId(id);
    const hash = accountHashOf(identity);
    const state = await this.deps.stateStore.load();
    const existing = state.accounts[id];
    if (existing !== undefined && !replace) {
      throw new SwapRefusedError(
        `account ${id} is already in the vault; to redo its login use --replace (the new login replaces the vault copy)`,
        SwapRefusalCode.AccountExists,
      );
    }
    if (existing !== undefined && existing.accountHash !== hash) {
      throw new SwapRefusedError(
        `the login belongs to a different real account; id ${id} already belongs to another account. Nothing was stored`,
        SwapRefusalCode.IdentityMismatch,
      );
    }
    const duplicate = Object.entries(state.accounts).find(
      ([otherId, entry]) => entry.accountHash === hash && otherId !== id,
    );
    if (duplicate !== undefined) {
      throw new SwapRefusedError(
        `this real account is already in the vault as ${duplicate[0]}; an account has a single id (one live holder per account)`,
        SwapRefusalCode.SameRealAccount,
      );
    }
    return { state, existing, hash };
  }

  /**
   * Takes an account out of the vault: its `claude-accounts.<id>` item and its entry in the swap state. It never
   * touches the default login, a folder or a swap backup. The account that is live in the default login is refused.
   * Returns false when there was nothing to remove.
   */
  async remove(id: AccountId): Promise<boolean> {
    assertValidAccountId(id);
    return this.locked(() => this.removeLocked(id));
  }

  private locked<T>(work: () => Promise<T>): Promise<T> {
    return this.deps.withLock === undefined ? work() : this.deps.withLock(work);
  }

  private async removeLocked(id: AccountId): Promise<boolean> {
    const state = await this.deps.stateStore.load();
    if (state.activeAccountId === id) {
      throw new SwapRefusedError(
        `account ${id} is the one active in the default login; swap to another account first`,
        SwapRefusalCode.ActiveAccount,
      );
    }
    const held = state.accounts[id];
    const inKeychain = await this.has(id);
    if (held === undefined && !inKeychain) return false;
    if (inKeychain) await this.deps.keychain.delete(vaultService(id), this.deps.keychainAccount);
    const { [id]: _removed, ...rest } = state.accounts;
    await this.deps.stateStore.save({ ...state, accounts: rest });
    return true;
  }

  /** Changes the friendly name kept in the swap state for an account (a label, never a secret). */
  async setLabel(id: AccountId, label: string): Promise<void> {
    await this.locked(async () => {
      const state = await this.deps.stateStore.load();
      const held = state.accounts[id];
      if (held === undefined) return;
      await this.deps.stateStore.save({
        ...state,
        accounts: { ...state.accounts, [id]: { ...held, label } },
      });
    });
  }

  /**
   * Stores in the vault a credential obtained by independent login (`cca vault login`): its own refresh token,
   * not shared with any other holder. The account enters as parked. Reusing an id requires `replace` and the
   * same real account; the same real account under another id is refused (one id per account).
   */
  async recordLogin(
    id: AccountId,
    credential: string,
    identity: OAuthAccount,
    label: string | null,
    replace: boolean,
  ): Promise<ImportResult> {
    assertValidAccountId(id);
    if (!looksLikeClaudeCredential(credential)) {
      throw new SwapRefusedError(
        "the login did not produce a credential with the expected Claude Code shape; nothing was stored",
      );
    }
    const { state, existing, hash } = await this.checkLogin(id, identity, replace);
    await this.put(id, credential, identity);
    const now = this.deps.clock.now().toISOString();
    const isActive = existing?.state === VaultState.Active && state.activeAccountId === id;
    const entry: AccountVaultState = {
      // An account that is live in the slot stays active: the new login is only the vault copy, still just a backup.
      state: isActive ? VaultState.Active : VaultState.Parked,
      accountHash: hash,
      vaultObsolete: isActive,
      vaultIndependent: true,
      label: label ?? existing?.label ?? null,
      source: SourceKind.Login,
      sourceFolder: null,
      updatedAt: now,
    };
    await this.deps.stateStore.save({ ...state, accounts: { ...state.accounts, [id]: entry } });
    return { id, accountHash: hash, source: SourceKind.Login, warnings: [] };
  }
}

export const CREDENTIALS_FILE_NAME = ".credentials.json";

export async function readCredentialsFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
