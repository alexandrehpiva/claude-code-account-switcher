import { createHash } from "node:crypto";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, KeychainPort } from "../core/types.js";
import { SLOT_SERVICE } from "../swap/constants.js";
import { isRecord } from "../swap/identity.js";
import { SwapStateStore, swapStatePath } from "../swap/state-store.js";
import { Vault } from "../swap/vault.js";

const SLOT_CACHE_MS = 1000;
const OWNER_REBUILD_MS = 20_000;
/** A token that expires sooner than this is not worth repeating a request with. */
const MIN_REMAINING_MS = 30_000;
const FINGERPRINT_CHARS = 16;

/** The credential now in the slot, as the router needs it. Lives in memory only; never logged. */
export interface SlotCredential {
  readonly bearer: string;
}

/** Which account a bearer belongs to, and the credential the slot holds now. */
export interface CredentialBook {
  slotCredential(): Promise<SlotCredential | null>;
  /** Account that owns this bearer token; null = unknown. */
  ownerOf(bearer: string): Promise<AccountId | null>;
  invalidate(): void;
}

function fingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, FINGERPRINT_CHARS);
}

function accessTokenOf(credential: string, now: number | null): string | null {
  try {
    const parsed: unknown = JSON.parse(credential);
    if (!isRecord(parsed) || !isRecord(parsed.claudeAiOauth)) return null;
    const { accessToken, expiresAt } = parsed.claudeAiOauth;
    if (typeof accessToken !== "string" || accessToken === "") return null;
    if (now !== null && typeof expiresAt === "number" && expiresAt - now < MIN_REMAINING_MS) return null;
    return accessToken;
  } catch {
    return null;
  }
}

export interface KeychainCredentialBookDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly clock: ClockPort;
}

/**
 * Reads the credential cca already keeps: the slot item Claude Code itself uses (after a swap it holds the new
 * account) and the vault items (to tell which account a request's token belongs to). No copy is made: the token is
 * read when needed, kept in memory for a second and never written anywhere.
 */
export class KeychainCredentialBook implements CredentialBook {
  private slotCache: { at: number; value: SlotCredential | null } | null = null;
  private owners: { at: number; byFingerprint: Map<string, AccountId> } | null = null;

  constructor(private readonly deps: KeychainCredentialBookDeps) {}

  invalidate(): void {
    this.slotCache = null;
    this.owners = null;
  }

  async slotCredential(): Promise<SlotCredential | null> {
    const now = this.deps.clock.now().getTime();
    if (this.slotCache !== null && now - this.slotCache.at < SLOT_CACHE_MS) return this.slotCache.value;
    let value: SlotCredential | null = null;
    try {
      const text = await this.deps.keychain.read(SLOT_SERVICE, this.deps.keychainAccount);
      const token = text === undefined ? null : accessTokenOf(text, now);
      value = token === null ? null : { bearer: token };
    } catch {
      value = null;
    }
    this.slotCache = { at: now, value };
    return value;
  }

  async ownerOf(bearer: string): Promise<AccountId | null> {
    const wanted = fingerprint(bearer);
    const known = this.owners?.byFingerprint.get(wanted);
    if (known !== undefined) return known;
    const now = this.deps.clock.now().getTime();
    if (this.owners !== null && now - this.owners.at < OWNER_REBUILD_MS) return null;
    this.owners = { at: now, byFingerprint: await this.readOwners() };
    return this.owners.byFingerprint.get(wanted) ?? null;
  }

  private async readOwners(): Promise<Map<string, AccountId>> {
    const result = new Map<string, AccountId>();
    try {
      const state = await new SwapStateStore(swapStatePath(this.deps.paths)).load();
      const vault = new Vault({
        paths: this.deps.paths,
        keychain: this.deps.keychain,
        keychainAccount: this.deps.keychainAccount,
        clock: this.deps.clock,
        stateStore: new SwapStateStore(swapStatePath(this.deps.paths)),
      });
      const slotToken = (await this.slotCredential())?.bearer;
      if (slotToken !== undefined && state.activeAccountId !== null) {
        result.set(fingerprint(slotToken), state.activeAccountId);
      }
      for (const id of Object.keys(state.accounts)) {
        if (id === state.activeAccountId) continue;
        try {
          const token = accessTokenOf((await vault.get(id)).credential, null);
          if (token !== null) result.set(fingerprint(token), id);
        } catch {
          // an account that is not in the vault cannot be recognized by its token
        }
      }
    } catch {
      // no state: nobody is recognized, requests are treated as the active account's
    }
    return result;
  }
}
