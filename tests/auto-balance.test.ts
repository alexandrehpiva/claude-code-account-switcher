import { describe, expect, it } from "vitest";
import {
  AUTO_MODE_ENV,
  AutoMode,
  autoModeFromEnv,
  balancePressure,
  DEFAULT_BALANCE_PARAMS,
  decideBalanced,
  PressureMode,
} from "../src/auto/balance-decision.js";
import {
  decideUnattended,
  isDeliberateKeep,
  UnattendedAction,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import { at, HOUR, NOW, OTHER_FAR, sample } from "./auto-decision-support.js";
import { balanceInput } from "./balance-support.js";

const FIVE_RESET = at(4 * HOUR);
/** A calm account: the given 5 h usage, a week that is far from resetting. */
const calm = (five: number, week = 10) => ({ five, fiveReset: FIVE_RESET, week, weekReset: OTHER_FAR });

describe("which decision a process uses", () => {
  it("given no variable, an empty one or an unknown value, when the mode is read, then it is the standard decision", () => {
    // When / Then
    expect(autoModeFromEnv({})).toBe(AutoMode.Standard);
    expect(autoModeFromEnv({ [AUTO_MODE_ENV]: "" })).toBe(AutoMode.Standard);
    expect(autoModeFromEnv({ [AUTO_MODE_ENV]: "turbo" })).toBe(AutoMode.Standard);
  });

  it("given the variable says balance in any case with spaces, when the mode is read, then it is balance", () => {
    // When / Then
    expect(autoModeFromEnv({ [AUTO_MODE_ENV]: "  Balance " })).toBe(AutoMode.Balance);
  });
});

describe("the calibrated defaults", () => {
  it("given the shipped defaults, when they are read, then they are the values the simulator chose", () => {
    // When / Then
    expect(DEFAULT_BALANCE_PARAMS).toEqual({
      spreadPoints: 25,
      floorPercent: 15,
      weekWeight: 1.5,
      pressureMode: PressureMode.Max,
      minMinutesBetweenSwaps: null,
      weekExpiryEnabled: true,
    });
  });
});

describe("pressure of an account", () => {
  const params = { ...DEFAULT_BALANCE_PARAMS, weekWeight: 1 };

  it("given the 5 h window at 30% and the week at 50%, when the mode is max, then the pressure is the week's", () => {
    // When
    const pressure = balancePressure(sample("a", calm(30, 50)), new Date(NOW), params);

    // Then
    expect(pressure).toBe(50);
  });

  it("given the same account, when the mode is mean, then the pressure is the mean of the two windows", () => {
    // When
    const pressure = balancePressure(sample("a", calm(30, 50)), new Date(NOW), {
      ...params,
      pressureMode: PressureMode.Mean,
    });

    // Then
    expect(pressure).toBe(40);
  });

  it("given a week weight of 1.5, when the week is at 40%, then it counts as 60", () => {
    // When
    const pressure = balancePressure(sample("a", calm(10, 40)), new Date(NOW), {
      ...params,
      weekWeight: 1.5,
    });

    // Then
    expect(pressure).toBe(60);
  });

  it("given a blocked account, when the pressure is read, then it is 100", () => {
    // When
    const pressure = balancePressure(sample("a", { ...calm(100), blocked: true }), new Date(NOW), params);

    // Then
    expect(pressure).toBe(100);
  });

  it("given a window whose reset has passed, when the pressure is read, then that window counts as empty", () => {
    // When
    const pressure = balancePressure(
      sample("a", { five: 80, fiveReset: at(-HOUR), week: 20, weekReset: OTHER_FAR }),
      new Date(NOW),
      params,
    );

    // Then
    expect(pressure).toBe(20);
  });
});

describe("balancing the load", () => {
  it("given the active account 30 points heavier than another, when it decides, then the slot moves to the lighter one", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(45), b: calm(15) } });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.BalanceSpread);
    expect(decision.to).toBe("b");
    expect(decision.message).toContain("Balance");
  });

  it("given the same case, when the standard decision runs, then it keeps the account (balance is the only one that moves)", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(45), b: calm(15) } });

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given a gap below the margin, when it decides, then it keeps the active account", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(30), b: calm(20) } });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given a big gap but the active account below the floor, when it decides, then it keeps it", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(8), b: calm(0) } });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, spreadPoints: 5, floorPercent: 20 });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given three candidates, when it moves, then the slot goes to the lightest", () => {
    // Given
    const input = balanceInput({
      active: "a",
      accounts: { a: calm(60), b: calm(35), c: calm(5), d: calm(20) },
    });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.to).toBe("c");
  });

  it("given a heavy week on the lighter-5 h account, when it decides, then the week counts and the slot goes to the account with room in both", () => {
    // Given: a is at 30 in both windows; b has a calm 5 h window but a week at 70; c is calm in both.
    const input = balanceInput({
      active: "a",
      accounts: { a: calm(30, 30), b: calm(5, 70), c: calm(10, 10) },
    });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.to).toBe("c");
  });

  it("given the last swap 10 minutes ago, when the gap is big, then it waits and says so as a deliberate keep", () => {
    // Given
    const input = balanceInput({
      active: "a",
      accounts: { a: calm(50), b: calm(10) },
      lastSwapMinutesAgo: 10,
    });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
    expect(isDeliberateKeep(decision)).toBe(true);
  });

  it("given its own interval of 5 minutes, when the last swap was 10 minutes ago, then it moves", () => {
    // Given
    const input = balanceInput({
      active: "a",
      accounts: { a: calm(50), b: calm(10) },
      lastSwapMinutesAgo: 10,
    });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, minMinutesBetweenSwaps: 5 });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given the active account reserved by someone else, when the gap is big, then it is not taken away", () => {
    // Given
    const reservations = [
      { accountId: "a", holder: "user", reason: "interactive session", expiresAt: at(HOUR) },
    ];
    const input = balanceInput({ active: "a", accounts: { a: calm(50), b: calm(10) }, reservations });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the lighter account is blocked, when it decides, then it is not a destination", () => {
    // Given
    const input = balanceInput({
      active: "a",
      accounts: { a: calm(60), b: { ...calm(100), blocked: true }, c: calm(30) },
    });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.to).toBe("c");
  });

  it("given a preferred class that the standard decision returns to, when balance is on, then the class return does not pull the load", () => {
    // Given: the active account is personal at 20%, a work account is at 10%: a 10-point gap, under the margin.
    const accounts = { a: calm(20), b: calm(10, 5) };
    const classes = { a: "personal", b: "work" } as const;

    // When
    const standard = decideUnattended(balanceInput({ active: "a", accounts, classes }));
    const balanced = decideBalanced(balanceInput({ active: "a", accounts, classes }));

    // Then
    expect(standard.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(balanced.action).toBe(UnattendedAction.Keep);
  });

  it("given the input, when it decides, then the caller's config is left as it was", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(45), b: calm(15) } });
    const before = JSON.stringify(input.config);

    // When
    decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, weekExpiryEnabled: false });

    // Then
    expect(JSON.stringify(input.config)).toBe(before);
  });
});

describe("hard limits and the destination of a forced exit", () => {
  it("given the active account over the threshold, when two accounts could receive it, then the lightest gets it, not the one whose room expires first", () => {
    // Given: b's 5 h window resets sooner (the standard order puts it first); c is lighter.
    const accounts = {
      a: calm(90),
      b: { five: 30, fiveReset: at(1 * HOUR), week: 10, weekReset: OTHER_FAR },
      c: { five: 5, fiveReset: at(4 * HOUR), week: 10, weekReset: OTHER_FAR },
    };

    // When
    const standard = decideUnattended(balanceInput({ active: "a", accounts }));
    const balanced = decideBalanced(balanceInput({ active: "a", accounts }));

    // Then
    expect(standard.to).toBe("b");
    expect(balanced.action).toBe(UnattendedAction.Swap);
    expect(balanced.reason).toBe(standard.reason);
    expect(balanced.to).toBe("c");
  });

  it("given a blocked active account, when balance decides, then it leaves at once for the lightest", () => {
    // Given
    const input = balanceInput({
      active: "a",
      accounts: { a: { ...calm(100), blocked: true }, b: calm(40), c: calm(10) },
    });

    // When
    const decision = decideBalanced(input);

    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.to).toBe("c");
  });

  it("given the active account that cannot be measured, when balance decides, then it behaves exactly like the standard one", () => {
    // Given
    const input = {
      ...balanceInput({ active: "a", accounts: { a: calm(50), b: calm(10) } }),
      usage: new Map([["b", sample("b", calm(10))]]),
    };

    // When / Then
    expect(decideBalanced(input).reason).toBe(decideUnattended(input).reason);
  });
});

describe("the week that is about to expire", () => {
  const expiringWeek = { five: 5, fiveReset: FIVE_RESET, week: 80, weekReset: at(10 * HOUR) };

  it("given another account whose week resets in 10 h with room, when the key is on, then the slot goes to it first (harvest)", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(30), b: expiringWeek, c: calm(0) } });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, weekExpiryEnabled: true });

    // Then
    expect(decision.reason).toBe(UnattendedReason.HarvestExpiring);
    expect(decision.to).toBe("b");
  });

  it("given the same case, when the key is off, then there is no harvest and balance picks the account with room", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: calm(40), b: expiringWeek, c: calm(0) } });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, weekExpiryEnabled: false });

    // Then
    expect(decision.reason).toBe(UnattendedReason.BalanceSpread);
    expect(decision.to).toBe("c");
  });

  it("given the active account's own week about to expire, when the key is on, then balance does not pull it away", () => {
    // Given: a would lose 20% of its week in 10 h; c is much lighter.
    const input = balanceInput({ active: "a", accounts: { a: expiringWeek, c: calm(0) } });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, weekExpiryEnabled: true });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.message).toContain("about to reset");
  });

  it("given the same active account, when the key is off, then it is just an account at 80% and balance moves the slot", () => {
    // Given
    const input = balanceInput({ active: "a", accounts: { a: expiringWeek, c: calm(0) } });

    // When
    const decision = decideBalanced(input, { ...DEFAULT_BALANCE_PARAMS, weekExpiryEnabled: false });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("c");
  });
});
