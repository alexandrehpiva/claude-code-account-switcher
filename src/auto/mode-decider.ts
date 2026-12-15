// The one place that turns "which mode is on" into the decision function. The hook, the schedule, the router, the
// simulation and the status all ask here, so they cannot disagree: the file `auto-modes.json` says the mode and the
// environment (`CCA_AUTO_MODE=balance`) wins over it for the process.
import {
  autoModeFromEnv,
  type BalanceParams,
  decideBalanced,
  AutoMode as EnvMode,
  PressureMode,
} from "./balance-decision.js";
import { AutoMode, type AutoModes } from "./modes-store.js";
import {
  decideUnattended,
  holdForManualSwap,
  type UnattendedDecision,
  type UnattendedInput,
} from "./unattended-decision.js";

export type DecideFn = (input: UnattendedInput) => UnattendedDecision;

export interface ModeDecider {
  /** The mode in force: the file's, or `balance` when the environment forces it. */
  readonly mode: AutoMode;
  readonly decide: DecideFn;
}

/** `balance` when `CCA_AUTO_MODE` asks for it; null = the environment forces nothing (unset, empty or another value). */
export function forcedAutoMode(env: Readonly<Record<string, string | undefined>>): AutoMode | null {
  return autoModeFromEnv(env) === EnvMode.Balance ? AutoMode.Balance : null;
}

/** The mode in force from the file and the environment. */
export function effectiveAutoMode(
  modes: AutoModes,
  env: Readonly<Record<string, string | undefined>>,
): AutoMode {
  return forcedAutoMode(env) ?? modes.mode;
}

/** The balance parameters the owner saved; the rest (the maximum pressure, the interval of `auto.json`) are the calibrated ones. */
export function balanceParamsOf(modes: AutoModes): BalanceParams {
  return {
    spreadPoints: modes.balance.spreadPoints,
    floorPercent: modes.balance.floorPercent,
    weekWeight: modes.balance.weekWeight,
    pressureMode: PressureMode.Max,
    minMinutesBetweenSwaps: null,
    weekExpiryEnabled: modes.weekExpiryEnabled,
  };
}

/** The decision function and the mode name for the saved modes and the environment. */
export function chooseDecider(
  modes: AutoModes,
  env: Readonly<Record<string, string | undefined>>,
): ModeDecider {
  const mode = effectiveAutoMode(modes, env);
  if (mode === AutoMode.Balance) {
    const params = balanceParamsOf(modes);
    return { mode, decide: (input) => holdForManualSwap(input, decideBalanced(input, params)) };
  }
  return { mode, decide: decideUnattended };
}
