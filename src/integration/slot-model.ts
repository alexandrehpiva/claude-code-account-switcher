import type { AccountId, AccountRecord } from "../core/types.js";
import type { VaultState } from "../swap/constants.js";
import type { SwapState } from "../swap/state-store.js";

/**
 * DYNAMIC SLOT MODEL
 *
 * An account with a null `configDir` used to be "the fixed account of the default slot (~/.claude)". With hot swap
 * the slot becomes a place that changes hands: a null folder means "whichever account is active in the slot now".
 * The vault state (`swap-state.json`, the single source, written only by the swap) says which account is active:
 *
 * - account with its own folder: stays itself (role `folder`); runs with its own CLAUDE_CONFIG_DIR;
 * - account without a folder that equals the vault's active one: is in the slot now (`active`), runs without the variable;
 * - account without a folder, in the vault, that is not the active one: parked (`parked`); using it requires swapping the slot first;
 * - account without a folder, outside the vault, while the vault has another active account: stale registry entry
 *   (`stale`), the slot today belongs to another account; it is neither runnable nor measurable by command;
 * - account without a folder and the vault with no active account: the slot is not under cca's control; the
 *   previous behaviour applies (`assumed`: the registry's account is the slot's).
 *
 * The registry's `vaulted` field is no longer read from the file: it is derived from the vault state (no duplication).
 */
export const SlotRole = {
  Folder: "folder",
  Active: "active",
  Parked: "parked",
  Stale: "stale",
  Assumed: "assumed",
} as const;
export type SlotRole = (typeof SlotRole)[keyof typeof SlotRole];

export interface VaultInfo {
  readonly state: typeof VaultState.Parked | typeof VaultState.Active;
  /** true = the vault copy is only a backup (the live one is in the slot) or may be stale. */
  readonly copyObsolete: boolean;
}

export interface AccountView {
  /** The registry record with `vaulted` derived from the vault. */
  readonly account: AccountRecord;
  readonly role: SlotRole;
  /** The account lives in the default slot today (the vault marks it as active). */
  readonly inSlot: boolean;
  readonly vault: VaultInfo | null;
  /** `claude` can be opened on this account now, without swapping the slot. */
  readonly runnableNow: boolean;
  /** Why not (text in English), when `runnableNow` is false. */
  readonly blockedReason: string | null;
}

function roleOf(account: AccountRecord, state: SwapState): SlotRole {
  if (account.configDir !== null) return SlotRole.Folder;
  if (state.activeAccountId === account.id) return SlotRole.Active;
  if (state.accounts[account.id] !== undefined) return SlotRole.Parked;
  return state.activeAccountId === null ? SlotRole.Assumed : SlotRole.Stale;
}

function blockedReasonOf(role: SlotRole, account: AccountRecord, state: SwapState): string | null {
  if (role === SlotRole.Parked) {
    return `It is stored in the vault; to use it, swap the default slot (cca swap ${account.id}).`;
  }
  if (role === SlotRole.Stale) {
    return `The default slot currently belongs to account ${state.activeAccountId ?? "?"}; this account has no folder of its own and is not in it.`;
  }
  return null;
}

export function buildAccountViews(
  accounts: readonly AccountRecord[],
  state: SwapState,
): readonly AccountView[] {
  return accounts.map((record): AccountView => {
    const entry = state.accounts[record.id];
    const role = roleOf(record, state);
    const blockedReason = blockedReasonOf(role, record, state);
    return {
      account: { ...record, vaulted: entry !== undefined },
      role,
      inSlot: state.activeAccountId === record.id,
      vault: entry === undefined ? null : { state: entry.state, copyObsolete: entry.vaultObsolete },
      runnableNow: blockedReason === null,
      blockedReason,
    };
  });
}

/** Accounts that are in the vault but not in the registry (`vault import`/`login` registers them; this covers old state). */
export function vaultOnlyIds(accounts: readonly AccountRecord[], state: SwapState): readonly AccountId[] {
  const known = new Set(accounts.map((account) => account.id));
  return Object.keys(state.accounts).filter((id) => !known.has(id));
}

export interface SlotSummary {
  /** Active account in the slot according to the vault; null = the vault does not know (slot outside cca's control). */
  readonly activeAccountId: AccountId | null;
  readonly activeLabel: string | null;
  /** Accounts stored in the vault (that are not the active one). */
  readonly parkedIds: readonly AccountId[];
  readonly vaultOnlyIds: readonly AccountId[];
  /** When the slot last changed hands through cca (ISO, end of the last swap); null = no swap on record. */
  readonly changedAt: string | null;
}

export function summarizeSlot(
  views: readonly AccountView[],
  accounts: readonly AccountRecord[],
  state: SwapState,
): SlotSummary {
  const active = views.find((view) => view.inSlot);
  return {
    activeAccountId: state.activeAccountId,
    activeLabel: active?.account.label ?? null,
    parkedIds: Object.keys(state.accounts).filter((id) => id !== state.activeAccountId),
    vaultOnlyIds: vaultOnlyIds(accounts, state),
    changedAt: state.lastSwap?.finishedAt ?? null,
  };
}

/** Account whose Anthropic quota can be measured and that takes part in the automatic choice: not a stale registry entry. */
export function isAnthropicMeasurable(view: AccountView): boolean {
  return view.role !== SlotRole.Stale;
}
