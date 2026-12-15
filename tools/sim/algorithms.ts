// The algorithms the simulator compares. Every one runs the REAL decision of cca (`decideUnattended`, or the pure
// balance decision next to it); nothing here re-implements a rule. A variant is only a configuration.
import { type AutoConfig, autoConfigSchema } from "../../src/auto/auto-config.js";
import {
  type BalanceParams,
  DEFAULT_BALANCE_PARAMS,
  decideBalanced,
} from "../../src/auto/balance-decision.js";
import {
  decideUnattended,
  type UnattendedDecision,
  type UnattendedInput,
} from "../../src/auto/unattended-decision.js";

export const AlgorithmKind = { Standard: "standard", Balance: "balance" } as const;
export type AlgorithmKind = (typeof AlgorithmKind)[keyof typeof AlgorithmKind];

/** Numeric and boolean `auto.json` parameters a variant may override. */
export type ConfigOverrides = Readonly<Record<string, number | boolean | string>>;

export interface AlgorithmSpec {
  readonly name: string;
  readonly kind: AlgorithmKind;
  /** Overrides on top of the defaults of `auto.json` (the official behaviour). */
  readonly config: ConfigOverrides;
  /**
   * "Use the week that is about to expire": `enabled: false` turns the burn and the harvest off; `hours` sets both
   * week windows (the harvest one and the near-reset one). Absent = the official values (12 h, on).
   */
  readonly weekExpiry?: { readonly enabled: boolean; readonly hours?: number };
  readonly balance?: Partial<BalanceParams>;
}

export interface BuiltAlgorithm {
  readonly spec: AlgorithmSpec;
  readonly config: AutoConfig;
  readonly decide: (input: UnattendedInput) => UnattendedDecision;
}

export function configOf(spec: AlgorithmSpec): AutoConfig {
  const expiry = spec.weekExpiry;
  const expiryOverrides: Record<string, number | boolean> = {};
  if (expiry !== undefined) {
    if (!expiry.enabled) {
      expiryOverrides.burnExpiring = false;
      expiryOverrides.harvestWeekHours = 0;
    } else if (expiry.hours !== undefined) {
      expiryOverrides.harvestWeekHours = expiry.hours;
      expiryOverrides.nearResetWeekHours = expiry.hours;
    }
  }
  return autoConfigSchema.parse({
    version: 1,
    enabled: true,
    unattended: true,
    authorizedBy: null,
    authorizedAt: null,
    ...spec.config,
    ...expiryOverrides,
  });
}

export function buildAlgorithm(spec: AlgorithmSpec): BuiltAlgorithm {
  const config = configOf(spec);
  if (spec.kind === AlgorithmKind.Standard) return { spec, config, decide: decideUnattended };
  const params: BalanceParams = {
    ...DEFAULT_BALANCE_PARAMS,
    ...spec.balance,
    weekExpiryEnabled: spec.weekExpiry?.enabled ?? true,
  };
  return { spec, config, decide: (input) => decideBalanced(input, params) };
}

/** The standard decision as shipped: the baseline every other variant is compared with. */
export const STANDARD: AlgorithmSpec = { name: "standard", kind: AlgorithmKind.Standard, config: {} };

/** The values the plan proposes for the two threshold modes; the sweep checks them and their neighbours. */
export const MAX_MODE: AlgorithmSpec = {
  name: "max-use",
  kind: AlgorithmKind.Standard,
  config: { thresholdPercent: 92, ceilingPercent: 99 },
};
export const CAUTIOUS_MODE: AlgorithmSpec = {
  name: "cautious",
  kind: AlgorithmKind.Standard,
  config: {
    thresholdPercent: 75,
    projectionSafetyFactor: 1.5,
    projectionHorizonMinutes: 15,
    minRunwayMinutes: 30,
  },
};
