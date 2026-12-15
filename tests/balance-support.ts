// Multi-account decision builder for the balance-mode tests (no disk, no clock).
import type { AutoConfig } from "../src/auto/auto-config.js";
import type { UnattendedInput } from "../src/auto/unattended-decision.js";
import type { AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { configOf, MIN, NOW, NOW_MS, sample, type Win } from "./auto-decision-support.js";
import { account, hashFor } from "./integration-support.js";

export interface BalanceSpec {
  readonly active: string;
  /** Usage per account id (the active one included). */
  readonly accounts: Readonly<Record<string, Win>>;
  readonly classes?: Readonly<Record<string, "work" | "personal">>;
  readonly config?: Partial<AutoConfig>;
  readonly lastSwapMinutesAgo?: number;
  readonly reservations?: readonly Reservation[];
  readonly limitHit?: boolean;
}

function stateOf(active: string, ids: readonly string[]): SwapState {
  const entry = (id: string) => ({
    state: id === active ? VaultState.Active : VaultState.Parked,
    accountHash: hashFor(id),
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: Object.fromEntries(ids.map((id) => [id, entry(id)])),
  };
}

/** Input of the decision with the 85% threshold of the official defaults (class return and burn as shipped unless overridden). */
export function balanceInput(spec: BalanceSpec): UnattendedInput {
  const ids = Object.keys(spec.accounts);
  const records: AccountRecord[] = ids.map((id) => account(id, { class: spec.classes?.[id] ?? "work" }));
  const usage = new Map<string, UsageSample>(ids.map((id) => [id, sample(id, spec.accounts[id] ?? {})]));
  return {
    config: configOf({ thresholdPercent: 85, moveToFirstReturn: true, burnExpiring: true, ...spec.config }),
    views: buildAccountViews(records, stateOf(spec.active, ids)),
    activeAccountId: spec.active,
    usage,
    policy: PROPOSED_POLICY,
    reservations: spec.reservations ?? [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt:
      spec.lastSwapMinutesAgo === undefined ? null : new Date(NOW_MS - spec.lastSwapMinutesAgo * MIN),
    history: new Map(),
    ...(spec.limitHit === undefined ? {} : { limitHit: spec.limitHit }),
  };
}
