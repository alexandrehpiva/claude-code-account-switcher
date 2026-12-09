import { describe, expect, it } from "vitest";
import {
  exitVerdict,
  UnattendedAction,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import { at, decide, FAR, HOUR, MIN, NOW_MS, type Win } from "./auto-decision-support.js";

const FIVE_RESET = at(2 * HOUR);
const NEAR_RESET = at(20 * MIN);

/** Five agents on the active account: 1.5 points every 30 s, from 55% to 70% over 5 min. */
function agentsHistory(): Win[] {
  return Array.from({ length: 11 }, (_, index) => ({
    five: 55 + index * 1.5,
    fiveReset: FIVE_RESET,
    week: 40,
    weekReset: FAR,
    measuredAt: new Date(NOW_MS - (10 - index) * 30_000).toISOString(),
  }));
}

describe("absolute ceiling", () => {
  it("given the active account at 99.6% in the 5 h window and a free alternative, when it decides, then it swaps to the best alternative even 2 min after the last swap", () => {
    // Given
    const active = { five: 99.6, fiveReset: FIVE_RESET, week: 40, weekReset: FAR };
    // When
    const decision = decide({ active, lastSwapMinutesAgo: 2 });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.message).toContain("reached 99.6%");
  });

  it("given a threshold of 100% and the active account at 99.6%, when it decides, then the ceiling makes it leave", () => {
    // Given
    const active = { five: 99.6, fiveReset: FIVE_RESET, week: 40, weekReset: FAR };
    // When
    const decision = decide({ active, config: { thresholdPercent: 100 }, lastSwapMinutesAgo: 2 });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitCeiling);
    expect(decision.to).toBe("b");
    expect(decision.message).toContain("is at 99.6%, at or above the 97% ceiling");
    expect(decision.plan?.ceilingPercent).toBe(97);
  });

  it("given a threshold of 100% and the active account at 96%, when it decides, then it stays (below the ceiling)", () => {
    // Given
    const active = { five: 96, fiveReset: FIVE_RESET, week: 40, weekReset: FAR };
    // When
    const decision = decide({ active, config: { thresholdPercent: 100 } });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given a configured ceiling of 95%, when the active account is at 95.5% with a threshold of 100%, then it leaves", () => {
    // When
    const decision = decide({
      active: { five: 95.5, fiveReset: FIVE_RESET, week: 40, weekReset: FAR },
      config: { thresholdPercent: 100, ceilingPercent: 95 },
    });
    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitCeiling);
  });

  it("given the week at 98% and the 5 h window at 10%, when it decides, then any window triggers the exit", () => {
    // When
    const decision = decide({
      active: { five: 10, fiveReset: FIVE_RESET, week: 98, weekReset: FAR },
      lastSwapMinutesAgo: 1,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.plan?.limitingWindow).toBe(WorstWindow.Week);
  });

  it("given the 5 h window at 97.5% with its reset in 20 min, when it decides, then the near-reset pin still keeps the account until 98%", () => {
    // When
    const stays = decide({ active: { five: 97.5, fiveReset: NEAR_RESET, week: 40, weekReset: FAR } });
    const leaves = decide({ active: { five: 98.2, fiveReset: NEAR_RESET, week: 40, weekReset: FAR } });
    // Then
    expect(stays.reason).toBe(UnattendedReason.StayNearReset);
    expect(leaves.action).toBe(UnattendedAction.Swap);
    expect(leaves.reason).toBe(UnattendedReason.ExitThreshold);
  });

  it("given the only alternative above the threshold but lighter than the active account, when the active is at 99.6%, then it swaps to it", () => {
    // When
    const decision = decide({
      active: { five: 99.6, fiveReset: FIVE_RESET, week: 40, weekReset: FAR },
      other: { five: 93, fiveReset: at(HOUR), week: 40, weekReset: FAR },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given an alternative heavier than the active account, when the active is at 99.6%, then it keeps the existing no-candidate behaviour", () => {
    // When
    const decision = decide({
      active: { five: 99.6, fiveReset: FIVE_RESET, week: 40, weekReset: FAR },
      other: { five: 99.8, fiveReset: at(HOUR), week: 40, weekReset: FAR },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
  });

  it("given exit verdicts, when the account is below every trigger, then there is none; the order is blocked, exit percentage, ceiling, projection", () => {
    // Given
    const base = {
      limitingWindow: WorstWindow.FiveHour,
      resetAt: null,
      nearReset: false,
      exitAtPercent: 100,
      projectedPercent: null,
      projectionExceeds: false,
      ratePerMinute: null,
      minutesToLimit: null,
      ceilingPercent: 97,
    };
    const worst = (percent: number) => ({ percent, window: WorstWindow.FiveHour });
    // Then
    expect(exitVerdict(base, worst(50), false)).toBeNull();
    expect(exitVerdict(base, worst(98), false)).toEqual({
      reason: UnattendedReason.ExitCeiling,
      urgent: true,
    });
    expect(exitVerdict(base, worst(100), true)).toEqual({
      reason: UnattendedReason.ExitBlocked,
      urgent: true,
    });
    expect(exitVerdict({ ...base, exitAtPercent: 90 }, worst(92), false)).toEqual({
      reason: UnattendedReason.ExitThreshold,
      urgent: true,
    });
    expect(exitVerdict({ ...base, projectionExceeds: true, projectedPercent: 98 }, worst(80), false)).toEqual(
      {
        reason: UnattendedReason.ExitProjected,
        urgent: false,
      },
    );
    expect(exitVerdict(base, worst(50), false, true)).toBeNull();
    expect(exitVerdict({ ...base, exitAtPercent: 90 }, worst(92), false, true)).toEqual({
      reason: UnattendedReason.ExitThreshold,
      urgent: true,
    });
  });
});

describe("preventive exit from the projection", () => {
  it("given five agents raising the 5 h window by 3 points per minute, when the active account is at 70%, then it swaps 8 min before the limit, 20 min after the last swap", () => {
    // Given
    const active = { five: 70, fiveReset: FIVE_RESET, week: 40, weekReset: FAR };
    // When
    const decision = decide({ active, history: agentsHistory(), lastSwapMinutesAgo: 20 });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(decision.to).toBe("b");
    // 3 points/min times the 1.25 safety factor = 3.75/min: 70 + 37.5 at the 10 min horizon, 100% in 8 min.
    expect(decision.plan?.ratePerMinute).toBeCloseTo(3.75, 5);
    expect(decision.plan?.projectedPercent).toBeCloseTo(107.5, 5);
    expect(decision.plan?.minutesToLimit).toBeCloseTo(8, 5);
    expect(decision.message).toContain("reaches 108% in 10 min (about 8 min to 100%)");
  });

  it("given the same agents right after a swap, when the projection reaches 100%, then the exit is urgent and skips the minimum interval", () => {
    // When
    const decision = decide({
      active: { five: 70, fiveReset: FIVE_RESET, week: 40, weekReset: FAR },
      history: agentsHistory(),
      lastSwapMinutesAgo: 3,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
  });

  it("given a slow rise that only reaches the safety margin, when it decides right after a swap, then it holds for the minimum interval", () => {
    // Given: 93% 10 min ago, 95% now: 0.2/min, times 1.25, over 10 min = 97.5 (below 100, above 100 - 3)
    const history = [
      { five: 93, fiveReset: FIVE_RESET, week: 10, weekReset: FAR, measuredAt: at(-10 * MIN) },
    ];
    const active = { five: 95, fiveReset: FIVE_RESET, week: 10, weekReset: FAR };
    // When
    const decision = decide({ active, history, config: { thresholdPercent: 99 }, lastSwapMinutesAgo: 5 });
    // Then
    expect(decision.plan?.projectedPercent).toBeCloseTo(97.5, 5);
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
  });

  it("given the same slow rise and a safety margin of 0, when it decides, then it stays (97.5% does not reach 100%)", () => {
    // Given
    const history = [
      { five: 93, fiveReset: FIVE_RESET, week: 10, weekReset: FAR, measuredAt: at(-10 * MIN) },
    ];
    const active = { five: 95, fiveReset: FIVE_RESET, week: 10, weekReset: FAR };
    // When
    const decision = decide({ active, history, config: { thresholdPercent: 99, safetyMarginPercent: 0 } });
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given a flat history at 96%, when it decides with a threshold of 99%, then the projection does not make it leave (not rising)", () => {
    // Given
    const history = [
      { five: 96, fiveReset: FIVE_RESET, week: 10, weekReset: FAR, measuredAt: at(-10 * MIN) },
    ];
    // When
    const decision = decide({
      active: { five: 96, fiveReset: FIVE_RESET, week: 10, weekReset: FAR },
      history,
      config: { thresholdPercent: 99 },
    });
    // Then
    expect(decision.plan?.projectionExceeds).toBe(false);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given a pace that crosses 100% but a reset in 3 min, when the usage is below the margin at the reset, then it keeps using the account until the end", () => {
    // Given: 93% 10 min ago, 96% now at 0.3/min: at the reset in 3 min it would be 97.1
    const reset = at(3 * MIN);
    const history = [{ five: 93, fiveReset: reset, week: 10, weekReset: FAR, measuredAt: at(-10 * MIN) }];
    // When
    const decision = decide({
      active: { five: 96, fiveReset: reset, week: 10, weekReset: FAR },
      history,
      config: { thresholdPercent: 99 },
    });
    // Then
    expect(decision.plan?.projectionExceeds).toBe(false);
    expect(decision.action).toBe(UnattendedAction.Keep);
  });
});

describe("blocked active account and limit reports", () => {
  it("given the active account blocked and a free alternative, when it decides right after a swap, then it swaps at once", () => {
    // When
    const decision = decide({
      active: { five: 100, fiveReset: FIVE_RESET, week: 40, weekReset: FAR, blocked: true },
      lastSwapMinutesAgo: 1,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.to).toBe("b");
  });

  it("given the active account that cannot be measured but was at 100% with its reset ahead, when it decides, then it counts as blocked and swaps", () => {
    // Given
    const history = [
      { five: 100, fiveReset: FIVE_RESET, week: 40, weekReset: FAR, blocked: true, measuredAt: at(-4 * MIN) },
    ];
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, history });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.message).toContain(
      "could not be measured now; the last measurement, 4 min ago, had it at the ceiling",
    );
  });

  it("given the active account that cannot be measured and was last seen at 80%, when it decides, then it does not swap blindly", () => {
    // Given
    const history = [{ five: 80, fiveReset: FIVE_RESET, week: 40, weekReset: FAR, measuredAt: at(-4 * MIN) }];
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, history });
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveNotMeasured);
  });

  it("given the last measurement at 100% but its reset already passed, when the account cannot be measured, then the old block does not count", () => {
    // Given
    const history = [
      { five: 100, fiveReset: at(-MIN), week: 40, weekReset: FAR, blocked: true, measuredAt: at(-10 * MIN) },
    ];
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, history });
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveNotMeasured);
  });

  it("given a limit report and a slow rise that only reaches the safety margin 5 min after a swap, when it decides, then it swaps; without the report it holds", () => {
    // Given
    const history = [
      { five: 93, fiveReset: FIVE_RESET, week: 10, weekReset: FAR, measuredAt: at(-10 * MIN) },
    ];
    const active = { five: 95, fiveReset: FIVE_RESET, week: 10, weekReset: FAR };
    const config = { thresholdPercent: 99 };
    // When
    const reported = decide({ active, history, config, lastSwapMinutesAgo: 5, limitHit: true });
    const quiet = decide({ active, history, config, lastSwapMinutesAgo: 5 });
    // Then
    expect(reported.action).toBe(UnattendedAction.Swap);
    expect(quiet.reason).toBe(UnattendedReason.MinInterval);
  });

  it("given a limit report and a comfortable active account, when it decides, then it keeps it (no reason to leave)", () => {
    // When
    const decision = decide({
      active: { five: 40, fiveReset: FIVE_RESET, week: 40, weekReset: FAR },
      limitHit: true,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });
});
