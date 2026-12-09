import { describe, expect, it } from "vitest";
import {
  exitVerdict,
  UnattendedAction,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import { decideCapacity, risingHistory } from "./auto-capacity-support.js";
import { at, DAY, decide, HOUR } from "./auto-decision-support.js";

const FIVE_RESET = at(2 * HOUR);
const WEEK_RESET = at(3 * DAY);

describe("the minimum interval between swaps does not hold an exit that cannot wait", () => {
  it("given the active account at the threshold 12 min after a swap, when it decides, then it swaps", () => {
    // When
    const decision = decide({
      active: { five: 91, fiveReset: FIVE_RESET, week: 40, weekReset: WEEK_RESET },
      lastSwapMinutesAgo: 12,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
  });

  it("given the active account blocked 1 min after a swap, when it decides, then it swaps", () => {
    const decision = decide({
      active: { five: 100, fiveReset: FIVE_RESET, week: 40, weekReset: WEEK_RESET, blocked: true },
      lastSwapMinutesAgo: 1,
    });
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given the active account below the threshold and calm 12 min after a swap, when it decides, then nothing moves it", () => {
    const decision = decide({
      active: { five: 43, fiveReset: FIVE_RESET, week: 40, weekReset: WEEK_RESET },
      lastSwapMinutesAgo: 12,
    });
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given the active account at 43% rising so fast it reaches 100% in under 10 min, 12 min after a swap, when it decides, then it swaps", () => {
    // Given: 6 points per minute for 10 minutes, ending at 43%; times 1.25 = 7.5/min, 100% in 7.6 min
    const history = risingHistory(43, 6, 10, FIVE_RESET, WEEK_RESET, 40);
    // When
    const decision = decide({
      active: { five: 43, fiveReset: FIVE_RESET, week: 40, weekReset: WEEK_RESET },
      history,
      lastSwapMinutesAgo: 12,
    });
    // Then
    expect(decision.plan?.minutesToLimit).toBeCloseTo(7.6, 1);
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
  });
});

describe("returning to the preferred class", () => {
  /** Active `personal-a` (not the preferred class) at 43%; the preferred-class account is at 15% with a window of the same size. */
  function returnSpec(perMinute: number, lastSwapMinutesAgo: number, workWindow = { five: 15 }) {
    return {
      active: "personal-a",
      accounts: [
        {
          id: "personal-a",
          class: "personal" as const,
          plan: "pro",
          win: { five: 43, fiveReset: FIVE_RESET, week: 5, weekReset: WEEK_RESET },
        },
        {
          id: "work-b",
          class: "work" as const,
          plan: "pro",
          win: { ...workWindow, fiveReset: FIVE_RESET, week: 5, weekReset: WEEK_RESET },
        },
      ],
      history: risingHistory(43, perMinute, 10, FIVE_RESET, WEEK_RESET, 5),
      lastSwapMinutesAgo,
    };
  }

  it("given a calm active account 12 min after a swap, when the preferred class has room, then it waits for the minimum interval", () => {
    // When
    const decision = decideCapacity(returnSpec(0.1, 12));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
    expect(decision.message).toContain(
      "Can go back to work-b. Less than 30 min since the last swap; waiting.",
    );
  });

  it("given a calm active account long after a swap, when the preferred class has room, then it returns", () => {
    const decision = decideCapacity(returnSpec(0.1, 45));
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(decision.to).toBe("work-b");
  });

  it("given the exact incident: 43% and rising 4 points per minute 12 min after a swap, when it decides, then it returns to the preferred class at once", () => {
    // Given: 4 pp/min, times 1.25 = 5/min: 11.4 min to 100%, projected 93% at the horizon (no early exit)
    // When
    const decision = decideCapacity(returnSpec(4, 12));
    // Then
    expect(decision.plan?.projectionExceeds).toBe(false);
    expect(decision.plan?.minutesToLimit).toBeCloseTo(11.4, 1);
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(decision.to).toBe("work-b");
    expect(decision.message).toContain("It should last about 17 min under the current load");
  });

  it("given the same incident and a preferred-class account that would only last 6 min, when it decides, then it does not move there", () => {
    // When: the preferred-class account is at 70%: 30 / 5 = 6 min under the load
    const decision = decideCapacity(returnSpec(4, 45, { five: 70 }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.to).toBeNull();
  });

  it("given a preferred-class account of a much larger window, when the load is heavy, then the return goes ahead because it lasts", () => {
    // Given: the same 70% on a window five times larger: 30 / 1 = 30 min under the load
    const spec = returnSpec(4, 12, { five: 70 });
    const decision = decideCapacity({
      ...spec,
      accounts: spec.accounts.map((item) => (item.id === "work-b" ? { ...item, plan: "max" } : item)),
    });
    // Then
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(decision.toRunway?.minutes).toBeCloseTo(30, 5);
  });

  it("given the incident's 43% rise a minute after the swap with the minimum interval raised, when it decides, then it still returns (the rule is not the interval)", () => {
    const decision = decideCapacity({ ...returnSpec(4, 1), config: { minMinutesBetweenSwaps: 120 } });
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
  });
});

describe("exit verdict urgency", () => {
  const plan = {
    limitingWindow: WorstWindow.FiveHour,
    resetAt: null,
    nearReset: false,
    exitAtPercent: 90,
    projectedPercent: 93,
    projectionExceeds: true,
    ratePerMinute: 5,
    minutesToLimit: 11.4,
    ceilingPercent: 97,
  };
  const worst = { percent: 43, window: WorstWindow.FiveHour };

  it("given a projection that reaches the margin but not 100% within the horizon, when the lead is 10 min, then it is not urgent; with a 15 min lead it is", () => {
    expect(exitVerdict(plan, worst, false)?.urgent).toBe(false);
    expect(exitVerdict(plan, worst, false, false, 15)?.urgent).toBe(true);
  });

  it("given an account at the exit percentage, when checked, then the threshold exit is urgent", () => {
    expect(exitVerdict({ ...plan, projectionExceeds: false }, { ...worst, percent: 91 }, false)).toEqual({
      reason: UnattendedReason.ExitThreshold,
      urgent: true,
    });
  });
});
