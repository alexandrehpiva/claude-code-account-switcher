// Builders for the priority tests: fictitious accounts, a fixed instant, the same decision input the run builds.

import type { AutoConfig } from "../src/auto/auto-config.js";
import { decideWithPriority, type PriorityOutcome } from "../src/auto/priority-decision.js";
import { PriorityPhase, type PriorityState } from "../src/auto/priority-store.js";
import {
  decideUnattended,
  type UnattendedDecision,
  type UnattendedInput,
} from "../src/auto/unattended-decision.js";
import { Origin } from "../src/core/origin.js";
import type { AccountClass, AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews, type IdentityIssue } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState } from "../src/swap/state-store.js";
import { at, configOf, DAY, HOUR, MIN, NOW, NOW_MS, sample, type Win } from "./auto-decision-support.js";
import { account, hashFor } from "./integration-support.js";

export { at, DAY, HOUR, MIN, NOW, NOW_MS };

export interface PriorityScenario {
  /** Account in the slot. */
  readonly active: string;
  /** Usage of each account (every account of the scenario is listed here). */
  readonly usage: Readonly<Record<string, Win>>;
  readonly classes?: Readonly<Record<string, AccountClass>>;
  /** Accounts outside the vault. */
  readonly notInVault?: readonly string[];
  /** Accounts whose folder is logged in as someone else. */
  readonly identityChanged?: readonly string[];
  /** Accounts missing from the registry (they still have a usage entry that is then ignored). */
  readonly folders?: readonly string[];
  readonly reservations?: readonly Reservation[];
  readonly config?: Partial<AutoConfig>;
  readonly lastSwapMinutesAgo?: number;
  readonly limitHit?: boolean;
  readonly removed?: readonly string[];
}

export function inputOf(scenario: PriorityScenario): UnattendedInput {
  const ids = Object.keys(scenario.usage);
  const removed = new Set(scenario.removed ?? []);
  const records: AccountRecord[] = ids
    .filter((id) => !removed.has(id))
    .map((id) => account(id, { class: scenario.classes?.[id] ?? "work" }));
  const hidden = new Set(scenario.notInVault ?? []);
  const entry = (id: string, state: typeof VaultState.Active | typeof VaultState.Parked) => ({
    state,
    accountHash: hashFor(id),
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  const state = {
    ...emptyState(),
    activeAccountId: scenario.active,
    accounts: Object.fromEntries(
      ids
        .filter((id) => !hidden.has(id) && !removed.has(id))
        .map((id) => [id, entry(id, id === scenario.active ? VaultState.Active : VaultState.Parked)]),
    ),
  };
  const issues = new Map<string, IdentityIssue>(
    (scenario.identityChanged ?? []).map((id) => [
      id,
      { kind: "changed", reason: "the folder is logged in as another account" },
    ]),
  );
  const usage = new Map<string, UsageSample>(ids.map((id) => [id, sample(id, scenario.usage[id] ?? {})]));
  return {
    config: configOf({ thresholdPercent: 85, ...scenario.config }),
    views: buildAccountViews(records, state, issues),
    activeAccountId: scenario.active,
    usage,
    policy: PROPOSED_POLICY,
    reservations: scenario.reservations ?? [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: scenario.folders ?? [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt:
      scenario.lastSwapMinutesAgo === undefined ? null : new Date(NOW_MS - scenario.lastSwapMinutesAgo * MIN),
    history: new Map(),
    ...(scenario.limitHit === undefined ? {} : { limitHit: scenario.limitHit }),
  };
}

export function priorityOf(overrides: Partial<PriorityState> = {}): PriorityState {
  return {
    accountId: "b",
    startedAt: at(-2 * HOUR),
    until: at(3 * HOUR),
    stopAtPercent: 100,
    phase: PriorityPhase.Holding,
    phaseSince: at(-2 * HOUR),
    waiting: null,
    relayingTo: null,
    returnAt: null,
    origin: Origin.App,
    ...overrides,
  };
}

export interface Evaluated {
  readonly base: UnattendedDecision;
  readonly outcome: PriorityOutcome;
}

/** Runs the default decision and then the priority on it, as the run and the router do. */
export function evaluate(
  scenario: PriorityScenario,
  priority: PriorityState | null,
  guardPaused = false,
): Evaluated {
  const input = inputOf(scenario);
  const base = decideUnattended(input);
  return { base, outcome: decideWithPriority({ input, base, priority, guardPaused }) };
}
