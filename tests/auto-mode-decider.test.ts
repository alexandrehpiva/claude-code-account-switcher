import { describe, expect, it } from "vitest";
import { AUTO_MODE_ENV } from "../src/auto/balance-decision.js";
import { chooseDecider, effectiveAutoMode, forcedAutoMode } from "../src/auto/mode-decider.js";
import { AutoMode, type AutoModes, defaultAutoModes } from "../src/auto/modes-store.js";
import {
  decideUnattended,
  UnattendedAction,
  type UnattendedInput,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import { at, HOUR } from "./auto-decision-support.js";
import { balanceInput } from "./balance-support.js";

const modesWith = (patch: Partial<AutoModes>): AutoModes => ({ ...defaultAutoModes(), ...patch });

describe("which mode is in force", () => {
  it("given the file says default and the environment is empty, when the mode is chosen, then it is default", () => {
    // When
    const chosen = chooseDecider(defaultAutoModes(), {});

    // Then
    expect(chosen.mode).toBe(AutoMode.Default);
    expect(chosen.decide).toBe(decideUnattended);
  });

  it("given the file says balance and the environment is empty, when the mode is chosen, then it is balance", () => {
    // When / Then
    expect(chooseDecider(modesWith({ mode: AutoMode.Balance }), {}).mode).toBe(AutoMode.Balance);
  });

  it("given the file says default and CCA_AUTO_MODE=balance, when the mode is chosen, then the environment wins", () => {
    // Given
    const env = { [AUTO_MODE_ENV]: "balance" };

    // When / Then
    expect(forcedAutoMode(env)).toBe(AutoMode.Balance);
    expect(effectiveAutoMode(defaultAutoModes(), env)).toBe(AutoMode.Balance);
  });

  it("given the file says balance and the environment has another value, when the mode is chosen, then the file stands", () => {
    // Given
    const env = { [AUTO_MODE_ENV]: "turbo" };

    // When / Then
    expect(forcedAutoMode(env)).toBeNull();
    expect(effectiveAutoMode(modesWith({ mode: AutoMode.Balance }), env)).toBe(AutoMode.Balance);
  });
});

/**
 * The numeric example of the balance mode: the accounts of a balanced situation. Pressure: A is the larger of 52 and
 * 1.5 x 41 = 61.5, B 49.5, C 30; D has 2% of week left, less than the minimum slack.
 */
function example(options: { readonly bWeek: number; readonly bWeekResetsInHours: number }): UnattendedInput {
  return balanceInput({
    active: "a",
    accounts: {
      a: { five: 52, fiveReset: at(2.5 * HOUR), week: 41, weekReset: at(72 * HOUR) },
      b: {
        five: 12,
        fiveReset: at(4 * HOUR),
        week: options.bWeek,
        weekReset: at(options.bWeekResetsInHours * HOUR),
      },
      c: { five: 30, fiveReset: at(1.6 * HOUR), week: 9, weekReset: at(120 * HOUR) },
      d: { five: 20, fiveReset: at(3 * HOUR), week: 98, weekReset: at(48 * HOUR) },
    },
    classes: { c: "personal", d: "personal" },
    config: { minMinutesBetweenSwaps: 30 },
    lastSwapMinutesAgo: 600,
  });
}

describe("the numeric example of the balance mode", () => {
  it("given the balanced situation, when the default decides, then it keeps A", () => {
    // Given
    const input = example({ bWeek: 33, bWeekResetsInHours: 120 });

    // When
    const decision = chooseDecider(defaultAutoModes(), {}).decide(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.rejected.find((entry) => entry.accountId === "d")).toBeDefined();
  });

  it("given the same situation, when balance decides, then the slot goes to C with balance-spread", () => {
    // Given
    const input = example({ bWeek: 33, bWeekResetsInHours: 120 });

    // When
    const decision = chooseDecider(modesWith({ mode: AutoMode.Balance }), {}).decide(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.BalanceSpread);
    expect(decision.to).toBe("c");
    expect(decision.message).toContain(
      "a is at 62% of pressure and c at 30%, 32 points lighter (the margin is 25)",
    );
  });

  it("given B has 58% of the week and renews in 9 h with the switch on, when balance decides, then the harvest goes to B", () => {
    // Given
    const input = example({ bWeek: 58, bWeekResetsInHours: 9 });

    // When
    const decision = chooseDecider(modesWith({ mode: AutoMode.Balance }), {}).decide({
      ...input,
      config: { ...input.config, weekExpiryEnabled: true },
    });

    // Then
    expect(decision.reason).toBe(UnattendedReason.HarvestExpiring);
    expect(decision.to).toBe("b");
  });

  it("given the same situation with the switch off, when balance decides, then the slot goes to C with balance-spread", () => {
    // Given
    const input = example({ bWeek: 58, bWeekResetsInHours: 9 });
    const modes = modesWith({ mode: AutoMode.Balance, weekExpiryEnabled: false });

    // When
    const decision = chooseDecider(modes, {}).decide({
      ...input,
      config: { ...input.config, weekExpiryEnabled: false },
    });

    // Then
    expect(decision.reason).toBe(UnattendedReason.BalanceSpread);
    expect(decision.to).toBe("c");
  });

  it("given the saved balance parameters, when balance decides, then they are the ones used", () => {
    // Given: a margin of 40 points is wider than the 32 of the situation
    const input = example({ bWeek: 33, bWeekResetsInHours: 120 });
    const modes = modesWith({
      mode: AutoMode.Balance,
      balance: { spreadPoints: 40, floorPercent: 15, weekWeight: 1.5 },
    });

    // When
    const decision = chooseDecider(modes, {}).decide(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the owner swapped by hand a minute ago and respectManualMinutes is on, when balance wants to move, then it is held", () => {
    // Given
    const input = example({ bWeek: 33, bWeekResetsInHours: 120 });
    const now = input.now.getTime();

    // When
    const decision = chooseDecider(modesWith({ mode: AutoMode.Balance }), {}).decide({
      ...input,
      manualSwap: { at: new Date(now - 60_000), minutes: 30 },
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ManualSwapRespected);
  });
});
