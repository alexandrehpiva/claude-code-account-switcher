// Compact decision-level scenario builder for the preventive-exit tests (no disk, no clock).
import { type AutoConfig, autoConfigSchema } from "../src/auto/auto-config.js";
import { decideUnattended } from "../src/auto/unattended-decision.js";
import type { AccountRecord, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { account, hashFor } from "./integration-support.js";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const NOW = "2026-12-09T12:00:00.000Z";
export const NOW_MS = Date.parse(NOW);

export interface Win {
  readonly five?: number | null;
  readonly fiveReset?: string | null;
  readonly week?: number | null;
  readonly weekReset?: string | null;
  readonly blocked?: boolean;
  readonly measuredAt?: string;
}

export function at(deltaMs: number): string {
  return new Date(NOW_MS + deltaMs).toISOString();
}

export function sample(id: string, win: Win): UsageSample {
  return {
    accountId: id,
    measuredAt: win.measuredAt ?? NOW,
    source: "fixture",
    fiveHourPercent: win.five ?? null,
    fiveHourResetsAt: win.fiveReset ?? null,
    // A week that is left out of the fixture is a calm week; an explicit null is a week that was not measured.
    weeklyPercent: win.week === undefined ? 0 : win.week,
    weeklyResetsAt: win.weekReset ?? null,
    blocked: win.blocked ?? false,
  };
}

export function stateOf(active: string, parked: readonly string[]): SwapState {
  const entry = (id: string, state: typeof VaultState.Active | typeof VaultState.Parked) => ({
    state,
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
    accounts: {
      [active]: entry(active, VaultState.Active),
      ...Object.fromEntries(parked.map((id) => [id, entry(id, VaultState.Parked)])),
    },
  };
}

export function configOf(extra: Partial<AutoConfig> = {}): AutoConfig {
  return autoConfigSchema.parse({
    version: 1,
    enabled: true,
    unattended: true,
    authorizedBy: null,
    authorizedAt: null,
    // These scenarios were written for a 90% threshold; the default is now 85%, which `auto-threshold-85` covers.
    thresholdPercent: 90,
    // Written before the move to the first account to return existed: these scenarios wait instead.
    moveToFirstReturn: false,
    // These scenarios describe the plain exit rules; `auto-burn-expiring` covers the default (burn on).
    burnExpiring: false,
    ...extra,
  });
}

export interface DecideSpec {
  readonly active: Win;
  readonly other?: Win;
  readonly config?: Partial<AutoConfig>;
  /** The switch "use the week that is about to expire" (`auto-modes.json`); absent = on. */
  readonly weekExpiryEnabled?: boolean;
  readonly history?: readonly Win[];
  readonly lastSwapMinutesAgo?: number;
  readonly limitHit?: boolean;
  /** The active account has no current measurement (only the history). */
  readonly activeUnmeasured?: boolean;
  /** Consecutive runs in which the active account could not be measured. */
  readonly unmeasuredRounds?: number;
}

export const FAR = at(3 * DAY);
export const OTHER_FAR = at(5 * DAY);

/** Active account `a`, candidate `b` (plenty of headroom unless `other` says otherwise). */
export function decide(spec: DecideSpec) {
  const records: AccountRecord[] = ["a", "b"].map((id) => account(id, { class: "work" }));
  const other = spec.other ?? { five: 5, week: 10, weekReset: OTHER_FAR };
  const usage = new Map<string, UsageSample>([["b", sample("b", other)]]);
  if (spec.activeUnmeasured !== true) usage.set("a", sample("a", spec.active));
  return decideUnattended({
    config: {
      ...configOf(spec.config),
      ...(spec.weekExpiryEnabled === undefined ? {} : { weekExpiryEnabled: spec.weekExpiryEnabled }),
    },
    views: buildAccountViews(records, stateOf("a", ["b"])),
    activeAccountId: "a",
    usage,
    policy: PROPOSED_POLICY,
    reservations: [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt:
      spec.lastSwapMinutesAgo === undefined ? null : new Date(NOW_MS - spec.lastSwapMinutesAgo * MIN),
    history: new Map([["a", (spec.history ?? []).map((win) => sample("a", win))]]),
    ...(spec.limitHit === undefined ? {} : { limitHit: spec.limitHit }),
    ...(spec.unmeasuredRounds === undefined ? {} : { unmeasuredRounds: spec.unmeasuredRounds }),
  });
}
