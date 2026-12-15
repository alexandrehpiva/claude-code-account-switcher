import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario, ScenarioName } from "../src/auto/scenarios.js";
import { isDeliberateKeep, UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, DAY, decide, FAR, HOUR, MIN, NOW, OTHER_FAR } from "./auto-decision-support.js";

const BURN = { thresholdPercent: 85, burnExpiring: true };
const LEGACY = { thresholdPercent: 85, burnExpiring: false };

/** The owner's case: the week is at 88% and resets in 11 hours, the 5 h window is at 7%. */
const expiring = (extra: Record<string, unknown> = {}) => ({
  five: 7,
  fiveReset: at(3 * HOUR),
  week: 88,
  weekReset: at(11 * HOUR),
  ...extra,
});
const calm = { five: 20, fiveReset: at(3 * HOUR), week: 20, weekReset: OTHER_FAR };

describe("the option", () => {
  it("given the defaults, when the config is built, then burnExpiring is on", () => {
    // When / Then
    expect(defaultAutoConfig().burnExpiring).toBe(true);
  });
});

describe("spending the account whose week is about to reset", () => {
  it("given the week at 88% resetting in 11 h, when burn is on, then it stays and says it is spending the leftover", () => {
    // When
    const decision = decide({ active: expiring(), other: calm, config: BURN });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.BurnExpiring);
    expect(decision.message).toContain("resets");
    expect(isDeliberateKeep(decision)).toBe(true);
  });

  it("given the same case, when burn is off, then it is the old rule: stay-near-reset up to the near-reset ceiling", () => {
    // When
    const decision = decide({ active: expiring(), other: calm, config: LEGACY });

    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
  });

  it.each([
    ["the week at 98.5%, past the near-reset ceiling", { week: 98.5 }],
    ["the week at 99.5%", { week: 99.5 }],
    ["the 5 h window at 99%, past the absolute ceiling", { five: 99 }],
    ["the 5 h window at 96% and the week at 95%", { five: 96, week: 95 }],
  ])("given %s, when burn is on, then it still stays", (_name, window) => {
    // When
    const decision = decide({ active: expiring(window), other: calm, config: BURN });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.BurnExpiring);
  });

  it("given the week at 98.5%, when burn is off, then it leaves as before", () => {
    // When
    const decision = decide({ active: expiring({ week: 98.5 }), other: calm, config: LEGACY });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given a 5 h window rising fast toward the block, when burn is on, then the projection does not make it leave early", () => {
    // Given: 5 h 60% to 80% in 5 minutes, week expiring
    const history = [
      { five: 60, fiveReset: at(3 * HOUR), week: 88, weekReset: at(11 * HOUR), measuredAt: at(-5 * MIN) },
      { five: 70, fiveReset: at(3 * HOUR), week: 88, weekReset: at(11 * HOUR), measuredAt: at(-2.5 * MIN) },
    ];

    // When
    const burn = decide({ active: expiring({ five: 80 }), other: calm, config: BURN, history });
    const legacy = decide({ active: expiring({ five: 80 }), other: calm, config: LEGACY, history });

    // Then
    expect(burn.action).toBe(UnattendedAction.Keep);
    expect(legacy.action).toBe(UnattendedAction.Swap);
    expect(legacy.reason).toBe(UnattendedReason.ExitProjected);
  });

  it("given the account blocked on the 5 h window, when burn is on, then it leaves at once for the best other account", () => {
    // When
    const decision = decide({
      active: expiring({ five: 100, blocked: true }),
      other: calm,
      config: BURN,
      lastSwapMinutesAgo: 1,
    });

    // Then
    expect(decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitBlocked,
      to: "b",
    });
  });

  it("given the week used up (100%), when burn is on, then it is blocked and leaves", () => {
    // When
    const decision = decide({ active: expiring({ week: 100, blocked: true }), other: calm, config: BURN });

    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
  });

  it("given the week resetting in 20 h (outside the horizon), when burn is on, then the normal rule applies", () => {
    // When
    const burn = decide({
      active: expiring({ week: 90, weekReset: at(20 * HOUR) }),
      other: calm,
      config: BURN,
    });
    const legacy = decide({
      active: expiring({ week: 90, weekReset: at(20 * HOUR) }),
      other: calm,
      config: LEGACY,
    });

    // Then
    expect(burn.action).toBe(UnattendedAction.Swap);
    expect(burn.reason).toBe(UnattendedReason.ExitThreshold);
    expect({ ...burn, message: "" }).toEqual({ ...legacy, message: "" });
  });

  it("given the week resetting far away at 90%, when burn is on, then nothing about it changes", () => {
    // When
    const burn = decide({
      active: { five: 10, fiveReset: at(3 * HOUR), week: 90, weekReset: FAR },
      other: calm,
      config: BURN,
    });
    const legacy = decide({
      active: { five: 10, fiveReset: at(3 * HOUR), week: 90, weekReset: FAR },
      other: calm,
      config: LEGACY,
    });

    // Then
    expect(burn).toEqual(legacy);
  });

  it("given the usage of the active account could not be measured now (an earlier reading at the ceiling), when burn is on, then the safe fallback of the old rule applies", () => {
    // Given
    const history = [
      { five: 99, fiveReset: at(3 * HOUR), week: 88, weekReset: at(11 * HOUR), measuredAt: at(-2 * MIN) },
    ];

    // When
    const burn = decide({ active: {}, activeUnmeasured: true, other: calm, config: BURN, history });
    const legacy = decide({ active: {}, activeUnmeasured: true, other: calm, config: LEGACY, history });

    // Then
    expect(burn).toEqual(legacy);
  });

  it("given a burning account below the threshold, when the preferred class is elsewhere, then it does not go back to it", () => {
    // Given: a is of the work class and preferred; make the preference the other one
    const burn = decide({
      active: { five: 7, fiveReset: at(3 * HOUR), week: 60, weekReset: at(11 * HOUR) },
      other: { five: 5, week: 5, weekReset: OTHER_FAR },
      config: { ...BURN, preferClass: "personal" },
    });

    // Then
    expect(burn.action).toBe(UnattendedAction.Keep);
  });
});

describe("going back to the account that is about to expire", () => {
  const reopened = { five: 0, fiveReset: at(4 * HOUR), week: 88, weekReset: at(11 * HOUR) };

  it("given the 5 h window of the expiring account reopened and the slot on another account, when burn is on, then it goes back at once, even 10 minutes after a swap", () => {
    // When
    const burn = decide({
      active: { five: 30, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR },
      other: reopened,
      config: BURN,
      lastSwapMinutesAgo: 10,
    });
    const legacy = decide({
      active: { five: 30, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR },
      other: reopened,
      config: LEGACY,
      lastSwapMinutesAgo: 10,
    });

    // Then
    expect(burn).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.HarvestExpiring,
      to: "b",
    });
    expect(legacy.reason).toBe(UnattendedReason.MinInterval);
  });

  it("given the expiring account still blocked, when burn is on, then the slot stays where it is", () => {
    // When
    const decision = decide({
      active: { five: 30, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR },
      other: { ...reopened, five: 100, blocked: true },
      config: BURN,
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given an expiring account whose week has only 3% left, when burn is on, then it is not worth two swaps", () => {
    // When
    const decision = decide({
      active: { five: 30, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR },
      other: { ...reopened, week: 97 },
      config: BURN,
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the horizon changed to 5 h, when the week resets in 11 h, then it is not expiring and the normal rule applies", () => {
    // When
    const decision = decide({
      active: expiring({ week: 90 }),
      other: calm,
      config: { ...BURN, harvestWeekHours: 5, nearResetWeekHours: 5 },
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
  });
});

describe("what burn does not touch", () => {
  it("given the week of the active account at 90% resetting in 3 days and a calm other, when burn is on or off, then the decisions are the same", () => {
    // When
    const withBurn = decide({
      active: { five: 10, fiveReset: at(3 * HOUR), week: 90, weekReset: at(3 * DAY) },
      other: calm,
      config: BURN,
    });
    const without = decide({
      active: { five: 10, fiveReset: at(3 * HOUR), week: 90, weekReset: at(3 * DAY) },
      other: calm,
      config: LEGACY,
    });

    // Then
    expect(withBurn).toEqual(without);
  });
});

describe("the burn-expiring scenario", () => {
  const run = runScenario(ScenarioName.BurnExpiring, defaultAutoConfig(), new Date(NOW));
  const steps = run.timeline?.steps ?? [];
  /** The sequence of (account holding the slot, action, reason), with repeated neighbours collapsed. */
  const story = steps
    .map((step) => `${step.activeId} ${step.decision.action} ${step.decision.reason}`)
    .filter((line, index, all) => line !== all[index - 1]);

  it("given personal at 88% of the week with the 5 h window at 7%, when it plays out, then it spends the account, moves out when blocked, comes back when the 5 h window reopens and resumes the normal rule after the weekly reset", () => {
    // Then
    expect(story).toEqual([
      "personal keep burn-expiring",
      "personal swap exit-blocked",
      expect.stringMatching(/^work-[ab] keep active-within-limit$/),
      expect.stringMatching(/^work-[ab] swap harvest-expiring$/),
      "personal keep burn-expiring",
      "personal swap return-preferred",
      expect.stringMatching(/^work-[ab] keep active-within-limit$/),
    ]);
  });

  it("given the same scenario, when burn is off, then the account leaves at the old ceiling and never as a burn", () => {
    // When
    const legacy = runScenario(
      ScenarioName.BurnExpiring,
      { ...defaultAutoConfig(), burnExpiring: false },
      new Date(NOW),
    );

    // Then
    const reasons = (legacy.timeline?.steps ?? []).map((step) => step.decision.reason);
    expect(reasons).not.toContain(UnattendedReason.BurnExpiring);
    expect(reasons[0]).toBe(UnattendedReason.StayNearReset);
  });
});
