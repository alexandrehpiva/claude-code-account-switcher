import type { AccountId, AccountRecord } from "../core/types.js";
import type { VaultState } from "../swap/constants.js";
import type { SwapState } from "../swap/state-store.js";

/**
 * MODELO DO SLOT DINÂMICO (decisão da onda 4)
 *
 * Antes, uma conta com `configDir` nulo era "a conta fixa do slot padrão (~/.claude)". Com a troca a quente o slot
 * passa a ser um lugar que muda de dono: a pasta nula significa "a conta que estiver ativa no slot agora".
 * Quem diz qual é a conta ativa é o estado do cofre (`swap-state.json`, fonte única, gravado só pela troca):
 *
 * - conta com pasta própria: continua sendo ela (papel `folder`); roda com CLAUDE_CONFIG_DIR dela;
 * - conta sem pasta e igual à ativa do cofre: está no slot agora (`active`), roda sem a variável;
 * - conta sem pasta, no cofre, que não é a ativa: guardada (`parked`); usar exige trocar o slot antes;
 * - conta sem pasta, fora do cofre, enquanto o cofre tem outra conta ativa: registro velho (`stale`), o slot hoje
 *   é de outra conta; não serve para rodar nem para medir por comando;
 * - conta sem pasta e o cofre sem conta ativa: o slot não está sob controle do cca; vale o comportamento anterior
 *   (`assumed`: a conta do registro é a do slot).
 *
 *  * O campo `vaulted` do registro deixa de ser lido do arquivo: é derivado do estado do cofre (nenhuma duplicação).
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
  /** true = a cópia do cofre é só backup (a viva está no slot) ou pode estar velha. */
  readonly copyObsolete: boolean;
}

export interface AccountView {
  /** O registro com `vaulted` derivado do cofre. */
  readonly account: AccountRecord;
  readonly role: SlotRole;
  /** A conta vive hoje no slot padrão (o cofre a marca como ativa). */
  readonly inSlot: boolean;
  readonly vault: VaultInfo | null;
  /** Dá para abrir o `claude` nesta conta agora, sem trocar o slot. */
  readonly runnableNow: boolean;
  /** Por que não dá (texto em português), quando `runnableNow` é false. */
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
    return `Está guardada no cofre; para usá-la troque o slot padrão (cca swap ${account.id}).`;
  }
  if (role === SlotRole.Stale) {
    return `O slot padrão hoje é da conta ${state.activeAccountId ?? "?"}; esta conta não tem pasta própria e não está nele.`;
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

/** Contas que estão no cofre mas não no registro (o `vault import`/`login` as registra; isto cobre estado antigo). */
export function vaultOnlyIds(accounts: readonly AccountRecord[], state: SwapState): readonly AccountId[] {
  const known = new Set(accounts.map((account) => account.id));
  return Object.keys(state.accounts).filter((id) => !known.has(id));
}

export interface SlotSummary {
  /** Conta ativa no slot segundo o cofre; null = o cofre não sabe (slot fora do controle do cca). */
  readonly activeAccountId: AccountId | null;
  readonly activeLabel: string | null;
  /** Contas guardadas no cofre (que não são a ativa). */
  readonly parkedIds: readonly AccountId[];
  readonly vaultOnlyIds: readonly AccountId[];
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
  };
}

/** Conta cuja cota Anthropic dá para medir e que entra na escolha automática: nem a de registro velho. */
export function isAnthropicMeasurable(view: AccountView): boolean {
  return view.role !== SlotRole.Stale;
}
