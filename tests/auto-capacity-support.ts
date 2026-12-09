// Multi-account decision builder for the capacity tests (no disk, no clock).
import type { AutoConfig } from "../src/auto/auto-config.js";
import type { BurnProfile } from "../src/auto/capacity.js";
import { decideUnattended, type UnattendedDecision } from "../src/auto/unattended-decision.js";
import type { AccountRecord, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { at, configOf, MIN, NOW, NOW_MS, sample, type Win } from "./auto-decision-support.js";
import { account, hashFor } from "./integration-support.js";

export interface SimSpec {
  readonly id: string;
  readonly class?: "work" | "personal";
  readonly plan?: string | null;
  readonly win: Win;
}

export interface CapacitySpec {
  readonly active: string;
  readonly accounts: readonly SimSpec[];
  readonly config?: Partial<AutoConfig>;
  /** Measurements of the active account, oldest first. */
  readonly history?: readonly Win[];
  readonly lastSwapMinutesAgo?: number;
  readonly burnProfiles?: ReadonlyMap<string, BurnProfile>;
  /** Folders of the open sessions (default none). */
  readonly folders?: readonly string[];
  readonly foldersUnknown?: boolean;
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

/** A rise of `perMinute` points per minute on the 5 h window of `id`, ending at `endPercent` now, one point per minute. */
export function risingHistory(
  endPercent: number,
  perMinute: number,
  minutes: number,
  fiveReset: string,
  weekReset: string,
  week = 30,
): Win[] {
  return Array.from({ length: minutes + 1 }, (_, index) => {
    const back = minutes - index;
    return {
      five: endPercent - perMinute * back,
      fiveReset,
      week,
      weekReset,
      measuredAt: at(-back * MIN),
    };
  });
}

export function decideCapacity(spec: CapacitySpec): UnattendedDecision {
  const records: AccountRecord[] = spec.accounts.map((item) =>
    account(item.id, { class: item.class ?? "work", plan: item.plan ?? null }),
  );
  const usage = new Map<string, UsageSample>(
    spec.accounts.map((item) => [item.id, sample(item.id, item.win)]),
  );
  return decideUnattended({
    config: configOf(spec.config),
    views: buildAccountViews(
      records,
      stateOf(
        spec.active,
        spec.accounts.map((item) => item.id),
      ),
    ),
    activeAccountId: spec.active,
    usage,
    policy: PROPOSED_POLICY,
    reservations: [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: spec.folders ?? [],
    foldersUnknown: spec.foldersUnknown ?? false,
    timeZone: "UTC",
    lastSwapAt:
      spec.lastSwapMinutesAgo === undefined ? null : new Date(NOW_MS - spec.lastSwapMinutesAgo * MIN),
    history: new Map([[spec.active, (spec.history ?? []).map((win) => sample(spec.active, win))]]),
    ...(spec.burnProfiles === undefined ? {} : { burnProfiles: spec.burnProfiles }),
  });
}
