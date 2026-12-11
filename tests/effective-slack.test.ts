import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { Bottleneck, effectiveSlack, learnWeekPerFiveHourPoint } from "../src/auto/effective-slack.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, decide, FAR, HOUR, MIN, NOW, OTHER_FAR, sample } from "./auto-decision-support.js";

const PARAMS = defaultAutoConfig();
const NOW_DATE = new Date(NOW);
const slackOf = (win: Parameters<typeof sample>[1]) => effectiveSlack(sample("x", win), NOW_DATE, PARAMS);

describe("effective slack: 5 h window and week combined", () => {
  it("given the 5 h window at 10% and the week at 97%, when it is computed, then almost nothing is left and the week binds", () => {
    // When
    const slack = slackOf({ five: 10, fiveReset: at(4 * HOUR), week: 97, weekReset: FAR });
    // Then: 3 week points are worth 3 / 0.15 = 20 five-hour points, against 90 left in the window
    expect(slack?.bottleneck).toBe(Bottleneck.Week);
    expect(slack?.slackPercent).toBeCloseTo(3, 5);
    expect(slack?.points).toBeCloseTo(20, 5);
  });

  it("given the 5 h window at 80% resetting in 20 min and the week at 30%, when it is computed, then there is plenty (the window renews)", () => {
    // When
    const slack = slackOf({ five: 80, fiveReset: at(20 * MIN), week: 30, weekReset: FAR });
    // Then: 20 left + a whole renewal = 120 points; the week allows 70 / 0.15 = 466
    expect(slack?.bottleneck).toBe(Bottleneck.FiveHour);
    expect(slack?.points).toBeCloseTo(120, 5);
    expect(slack?.slackPercent).toBe(100);
  });

  it("given the same 80% with the reset 3 h away, when it is computed, then only the 20 points left count", () => {
    // When
    const slack = slackOf({ five: 80, fiveReset: at(3 * HOUR), week: 30, weekReset: FAR });
    // Then
    expect(slack?.points).toBeCloseTo(20, 5);
  });

  it("given a 5 h reset that already passed, when it is computed, then the window counts as empty", () => {
    expect(slackOf({ five: 95, fiveReset: at(-MIN), week: 10, weekReset: FAR })?.points).toBeCloseTo(100, 5);
  });

  it("given a window that was not measured, when it is computed, then there is no reading (not counted as free)", () => {
    expect(slackOf({ five: 10, fiveReset: at(HOUR), week: null })).toBeNull();
    expect(slackOf({ five: null, week: 10, weekReset: FAR })).toBeNull();
  });

  it("given a blocked account, when it is computed, then there is none", () => {
    expect(slackOf({ five: 100, fiveReset: at(HOUR), week: 10, weekReset: FAR, blocked: true })?.points).toBe(
      0,
    );
  });

  it("given a week at 100%, when it is computed, then there is none", () => {
    expect(slackOf({ five: 0, fiveReset: at(HOUR), week: 100, weekReset: FAR })?.points).toBe(0);
  });
});

describe("effective slack: learning the weekly cost of a 5 h point", () => {
  const point = (minutesAgo: number, five: number, week: number) =>
    sample("x", { five, fiveReset: at(HOUR), week, weekReset: FAR, measuredAt: at(-minutesAgo * MIN) });

  it("given a history where 80 points of the 5 h window cost 13 of the week, when it learns, then the cost is 0.1625", () => {
    // When
    const learned = learnWeekPerFiveHourPoint([point(30, 5, 14), point(20, 40, 19), point(10, 85, 27)]);
    // Then
    expect(learned).toBeCloseTo(13 / 80, 5);
  });

  it("given too little rise, when it learns, then there is no answer", () => {
    expect(learnWeekPerFiveHourPoint([point(10, 5, 14), point(5, 9, 14)])).toBeNull();
  });
});

describe("effective slack: ranking and floor of destinations", () => {
  const config = { thresholdPercent: 85 };
  const hot = { five: 96, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR };

  it("given two candidates with the same worst window, when the week of one is almost gone, then the one with real room goes first", () => {
    // Given: a is active; b has 5 h 10 / week 97 (3 real points) -- it is the only other account here
    const weak = decide({
      active: hot,
      other: { five: 10, fiveReset: at(4 * HOUR), week: 97, weekReset: OTHER_FAR },
      config,
    });
    // Then: 3 points of real room are below the 5 point floor: not a destination, although its 5 h window is calm
    expect(weak.to).toBeNull();
    expect(weak.rejected).toContainEqual({ accountId: "b", reason: "below-min-slack" });
  });

  it("given a candidate whose 5 h window is high but renews in 20 min, when the active one is at its threshold, then it is accepted", () => {
    // When
    const decision = decide({
      active: hot,
      other: { five: 80, fiveReset: at(20 * MIN), week: 30, weekReset: OTHER_FAR },
      config,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });
});

describe("last usable account: stays past the threshold when there is nowhere to go", () => {
  it("given the active account at 92% and the only other account spent, when it decides, then it stays on it up to the ceiling", () => {
    // When
    const decision = decide({
      active: { five: 92, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      other: { five: 100, fiveReset: at(2 * HOUR), week: 40, weekReset: OTHER_FAR, blocked: true },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.to).toBeNull();
    expect(decision.reason).not.toBe(UnattendedReason.ExitThreshold);
  });

  it("given the active account past the ceiling and room elsewhere, when it decides, then it leaves (staying is only for the last usable account)", () => {
    // When
    const decision = decide({
      active: { five: 97.5, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      other: { five: 10, fiveReset: at(2 * HOUR), week: 10, weekReset: OTHER_FAR },
      config: { thresholdPercent: 85 },
    });
    // Then: with room elsewhere it leaves
    expect(decision.action).toBe(UnattendedAction.Swap);
  });
});

describe("decimal precision near the limit", () => {
  it("given an integer reading of 99% (it may be 99.0 to 99.99) and room elsewhere, when it decides, then it leaves at once", () => {
    // When
    const decision = decide({
      active: { five: 99, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.fromWorst?.percent).toBe(99);
  });

  it("given fractional readings 98.4 then 98.9 a few minutes apart, when it decides, then the fraction feeds the projection and it leaves", () => {
    // When
    const decision = decide({
      active: { five: 98.9, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      history: [{ five: 98.4, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR, measuredAt: at(-3 * MIN) }],
      config: { thresholdPercent: 85 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.fromWorst?.percent).toBeCloseTo(98.9, 5);
    expect(decision.plan?.ratePerMinute).toBeGreaterThan(0.2);
  });
});
