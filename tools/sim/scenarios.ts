// The scenario matrix and the algorithm grids of the sweeps. All fictitious: accounts `acct-a`... and generated loads.

import { PressureMode } from "../../src/auto/balance-decision.js";
import { AlgorithmKind, type AlgorithmSpec, CAUTIOUS_MODE, MAX_MODE, STANDARD } from "./algorithms.js";
import { type AccountSpec, type FaultSpec, fleetOf, NO_FAULTS, Profile, type ScenarioSpec } from "./model.js";

export const DEFAULT_SWAP_OVERHEAD_UNITS = 3;

const NOISY: FaultSpec = {
  measureDelayMinutes: 2,
  measureFailChance: 0.1,
  loginExpiryPerDay: 0.3,
  loginExpiredMinutes: 180,
};

/** Accounts of different plans (sizes 1, 5, 5 and 20 relative to a Max 5x account's 5). */
const MIXED_FLEET: readonly AccountSpec[] = [
  { id: "acct-a", class: "work", plan: "pro", size: 1, weekPerFivePoint: 0.15 },
  { id: "acct-b", class: "personal", plan: "max5x", size: 5, weekPerFivePoint: 0.15 },
  { id: "acct-c", class: "work", plan: "max5x", size: 5, weekPerFivePoint: 0.15 },
  { id: "acct-d", class: "personal", plan: "max20x", size: 20, weekPerFivePoint: 0.15 },
];

interface ScenarioTemplate {
  readonly name: string;
  readonly profile: Profile;
  readonly utilization: number;
  readonly weekFactors?: readonly number[];
  readonly faults?: FaultSpec;
  readonly accounts?: readonly AccountSpec[];
}

/** The full matrix: load shapes, light to overloaded weeks, a noisy world and a mixed fleet. */
export const FULL_MATRIX: readonly ScenarioTemplate[] = [
  { name: "office-normal", profile: Profile.Office, utilization: 0.6 },
  { name: "office-heavy-light-weeks", profile: Profile.Office, utilization: 0.85, weekFactors: [1.4, 0.6] },
  { name: "bursts", profile: Profile.Bursts, utilization: 0.7 },
  { name: "evening", profile: Profile.Evening, utilization: 0.6 },
  { name: "steady", profile: Profile.Steady, utilization: 0.8 },
  { name: "office-noisy", profile: Profile.Office, utilization: 0.7, faults: NOISY },
  { name: "bursts-mixed-fleet", profile: Profile.Bursts, utilization: 0.7, accounts: MIXED_FLEET },
  { name: "office-overload", profile: Profile.Office, utilization: 1.05 },
];

/** A smaller matrix for the wide parameter grids. */
export const QUICK_MATRIX: readonly ScenarioTemplate[] = FULL_MATRIX.filter((template) =>
  ["office-heavy-light-weeks", "bursts", "evening", "office-noisy"].includes(template.name),
);

export function scenariosOf(
  matrix: readonly ScenarioTemplate[],
  seeds: readonly number[],
  days: number,
): ScenarioSpec[] {
  return matrix.flatMap((template) =>
    seeds.map((seed) => ({
      name: template.name,
      seed,
      days,
      accounts: template.accounts ?? fleetOf(4),
      profile: template.profile,
      utilization: template.utilization,
      weekFactors: template.weekFactors ?? [],
      faults: template.faults ?? NO_FAULTS,
      swapOverheadUnits: DEFAULT_SWAP_OVERHEAD_UNITS,
    })),
  );
}

function variant(
  name: string,
  config: AlgorithmSpec["config"],
  weekExpiry?: AlgorithmSpec["weekExpiry"],
): AlgorithmSpec {
  return { name, kind: AlgorithmKind.Standard, config, ...(weekExpiry === undefined ? {} : { weekExpiry }) };
}

/** The standard decision with each knob moved on its own: the sweep that checks the thresholds and the 15 h window. */
export function standardGrid(): AlgorithmSpec[] {
  const grid: AlgorithmSpec[] = [STANDARD];
  for (const hours of [5, 10, 12, 15, 20, 30, 45, 70]) {
    grid.push(variant(`standard-week-${hours}h`, {}, { enabled: true, hours }));
  }
  grid.push(variant("standard-week-expiry-off", {}, { enabled: false }));
  for (const threshold of [70, 75, 80, 85, 90, 92, 95]) {
    grid.push(variant(`standard-threshold-${threshold}`, { thresholdPercent: threshold }));
  }
  for (const ceiling of [95, 97, 99])
    grid.push(variant(`standard-ceiling-${ceiling}`, { ceilingPercent: ceiling }));
  for (const factor of [1, 1.25, 1.5, 2]) {
    grid.push(variant(`standard-factor-${factor}`, { projectionSafetyFactor: factor }));
  }
  for (const horizon of [5, 10, 15, 20]) {
    grid.push(variant(`standard-horizon-${horizon}`, { projectionHorizonMinutes: horizon }));
  }
  for (const runway of [0, 15, 30, 45])
    grid.push(variant(`standard-runway-${runway}`, { minRunwayMinutes: runway }));
  for (const interval of [10, 20, 30, 45, 60]) {
    grid.push(variant(`standard-interval-${interval}`, { minMinutesBetweenSwaps: interval }));
  }
  return grid;
}

/** The two week windows of the standard decision crossed: the harvest ("use what expires") and the near-reset one. */
export function windowsGrid(): AlgorithmSpec[] {
  const grid: AlgorithmSpec[] = [];
  for (const harvest of [0, 5, 10, 15, 20, 30, 45]) {
    for (const near of [5, 12, 15, 30]) {
      grid.push(
        variant(`standard-harvest-${harvest}h-near-${near}h`, {
          harvestWeekHours: harvest,
          nearResetWeekHours: near,
          ...(harvest === 0 ? { burnExpiring: false } : {}),
        }),
      );
    }
  }
  return grid;
}

/** The two threshold modes of the plan, each with its neighbours. */
export function modesGrid(): AlgorithmSpec[] {
  const grid: AlgorithmSpec[] = [STANDARD, MAX_MODE, CAUTIOUS_MODE];
  for (const threshold of [88, 90, 92, 94]) {
    for (const ceiling of [98, 99]) {
      grid.push(
        variant(`max-t${threshold}-c${ceiling}`, { thresholdPercent: threshold, ceilingPercent: ceiling }),
      );
    }
  }
  for (const threshold of [65, 70, 75, 80]) {
    for (const factor of [1.25, 1.5, 2]) {
      for (const runway of [15, 30]) {
        grid.push(
          variant(`cautious-t${threshold}-f${factor}-r${runway}`, {
            thresholdPercent: threshold,
            projectionSafetyFactor: factor,
            projectionHorizonMinutes: 15,
            minRunwayMinutes: runway,
          }),
        );
      }
    }
  }
  return grid;
}

export interface BalanceAxes {
  readonly spread: readonly number[];
  readonly floor: readonly number[];
  readonly weekWeight: readonly number[];
  readonly mode: readonly PressureMode[];
  readonly interval: readonly number[];
  readonly expiry: readonly (number | "off")[];
}

export const FULL_BALANCE_AXES: BalanceAxes = {
  spread: [8, 12, 16, 20, 25],
  floor: [0, 15, 30],
  weekWeight: [1, 1.5],
  mode: [PressureMode.Max, PressureMode.Mean],
  interval: [15, 30, 60],
  expiry: [15],
};

export function balanceName(parts: {
  spread: number;
  floor: number;
  weekWeight: number;
  mode: PressureMode;
  interval: number;
  expiry: number | "off";
}): string {
  return `balance-s${parts.spread}-f${parts.floor}-w${parts.weekWeight}-${parts.mode}-i${parts.interval}-x${parts.expiry}`;
}

export function balanceGrid(axes: BalanceAxes = FULL_BALANCE_AXES): AlgorithmSpec[] {
  const grid: AlgorithmSpec[] = [];
  for (const spread of axes.spread) {
    for (const floor of axes.floor) {
      for (const weekWeight of axes.weekWeight) {
        for (const mode of axes.mode) {
          for (const interval of axes.interval) {
            for (const expiry of axes.expiry) {
              grid.push({
                name: balanceName({ spread, floor, weekWeight, mode, interval, expiry }),
                kind: AlgorithmKind.Balance,
                config: {},
                weekExpiry: expiry === "off" ? { enabled: false } : { enabled: true, hours: expiry },
                balance: {
                  spreadPoints: spread,
                  floorPercent: floor,
                  weekWeight,
                  pressureMode: mode,
                  minMinutesBetweenSwaps: interval,
                },
              });
            }
          }
        }
      }
    }
  }
  return grid;
}

/** The short list the plan's comparison table is built from: the baseline, the threshold modes and the chosen balance settings. */
export function finalGrid(): AlgorithmSpec[] {
  const balance = (
    spread: number,
    mode: PressureMode,
    weekWeight: number,
    expiry: number | "off",
  ): AlgorithmSpec => ({
    name: balanceName({ spread, floor: 15, weekWeight, mode, interval: 30, expiry }),
    kind: AlgorithmKind.Balance,
    config: {},
    weekExpiry: expiry === "off" ? { enabled: false } : { enabled: true, hours: expiry },
    balance: {
      spreadPoints: spread,
      floorPercent: 15,
      weekWeight,
      pressureMode: mode,
      minMinutesBetweenSwaps: 30,
    },
  });
  return [
    STANDARD,
    variant("standard-week-10h", {}, { enabled: true, hours: 10 }),
    variant("standard-week-15h", {}, { enabled: true, hours: 15 }),
    variant("standard-week-expiry-off", {}, { enabled: false }),
    MAX_MODE,
    CAUTIOUS_MODE,
    balance(25, PressureMode.Max, 1.5, 15),
    balance(25, PressureMode.Max, 1.5, 12),
    balance(25, PressureMode.Max, 1.5, 10),
    balance(25, PressureMode.Max, 1.5, "off"),
    balance(16, PressureMode.Max, 1.5, 15),
    balance(20, PressureMode.Max, 1.5, 15),
    balance(25, PressureMode.Mean, 1.5, 15),
    balance(25, PressureMode.Max, 1, 15),
  ];
}
