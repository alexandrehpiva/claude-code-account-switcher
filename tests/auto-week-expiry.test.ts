import { describe, expect, it } from "vitest";
import { autoConfigSchema, defaultAutoConfig } from "../src/auto/auto-config.js";
import {
  DestinationTier,
  decideUnattended,
  UnattendedAction,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import {
  DEFAULT_WEEK_WINDOW_HOURS,
  effectiveWeekWindowHours,
  validateWeekWindow,
  WeekNoticeCode,
  weekExpiryActive,
  weekExpiryStatus,
  weekWindowNotices,
} from "../src/auto/week-expiry.js";
import type { AccountRecord, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import {
  at,
  configOf,
  decide,
  HOUR,
  MIN,
  NOW,
  NOW_MS,
  OTHER_FAR,
  sample,
  stateOf,
} from "./auto-decision-support.js";
import { account } from "./integration-support.js";

describe("the rule of the week windows", () => {
  it.each([5, 10, 15, 20, 100, 1000])(
    "given %s h, when it is checked, then it is accepted and used as is",
    (hours) => {
      // When / Then
      expect(validateWeekWindow(hours)).toBeNull();
      expect(effectiveWeekWindowHours(hours)).toBe(hours);
    },
  );

  it("given 0, when it is checked, then it is refused with the way out: turn the switch off", () => {
    // When / Then
    expect(validateWeekWindow(0)).toBe("use a window of 5 h or more; to not use it, turn the switch off");
  });

  it.each([7, 12, 13, 16.5])(
    "given %s, when it is checked, then it is refused with the multiples rule",
    (hours) => {
      // When / Then
      expect(validateWeekWindow(hours)).toBe("use multiples of 5");
    },
  );

  it.each([4, 1, -5])("given %s, when it is checked, then the message gives the minimum", (hours) => {
    // When / Then
    expect(validateWeekWindow(hours)).toBe("use multiples of 5, with a minimum of 5");
  });

  it.each([0, 4, 7, 12, 13, -5, Number.NaN, "text", null, undefined])(
    "given the saved value %s, when a decision reads it, then it reads 15 h",
    (value) => {
      // When / Then
      expect(effectiveWeekWindowHours(value)).toBe(DEFAULT_WEEK_WINDOW_HOURS);
      expect(DEFAULT_WEEK_WINDOW_HOURS).toBe(15);
    },
  );

  it("given the defaults, when the config is built, then both windows are 15 h", () => {
    // When
    const config = defaultAutoConfig();

    // Then
    expect([config.harvestWeekHours, config.nearResetWeekHours]).toEqual([15, 15]);
  });

  it("given a file with a window that is text, when it is parsed, then the read does not fail", () => {
    // When
    const parsed = autoConfigSchema.parse({
      ...defaultAutoConfig(),
      harvestWeekHours: "soon",
      nearResetWeekHours: -3,
    });

    // Then
    expect(Number.isNaN(parsed.harvestWeekHours)).toBe(true);
    expect(parsed.nearResetWeekHours).toBe(-3);
    expect(effectiveWeekWindowHours(parsed.harvestWeekHours)).toBe(15);
  });
});

describe("W6 and W7: what is read and what is told", () => {
  it("given a 13 in one field, when the notices are built, then only that field is named", () => {
    // When
    const notices = weekWindowNotices({ harvestWeekHours: 15, nearResetWeekHours: 13 }, NOW);

    // Then
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ code: WeekNoticeCode.Invalid, field: "nearResetWeekHours", at: NOW });
    expect(notices[0]?.message).toContain("read as 15 h");
  });

  it("given harvestWeekHours 0, when it is read, then the switch is off with window 15 and the notice says so", () => {
    // When
    const status = weekExpiryStatus({ harvestWeekHours: 0, nearResetWeekHours: 15 }, true);
    const notices = weekWindowNotices({ harvestWeekHours: 0, nearResetWeekHours: 15 }, NOW);

    // Then
    expect(status).toEqual({ enabled: false, harvestWeekHours: 15, nearResetWeekHours: 15 });
    expect(notices.map((notice) => notice.field)).toEqual(["harvestWeekHours"]);
    expect(notices[0]?.message).toContain("switch off");
  });

  it("given nearResetWeekHours 0, when it is read, then it is 15 and the switch is untouched", () => {
    // When
    const status = weekExpiryStatus({ harvestWeekHours: 15, nearResetWeekHours: 0 }, true);

    // Then
    expect(status).toEqual({ enabled: true, harvestWeekHours: 15, nearResetWeekHours: 15 });
    expect(weekWindowNotices({ harvestWeekHours: 15, nearResetWeekHours: 0 }, NOW)).toHaveLength(1);
  });

  it("given valid windows, when the notices are built, then there are none", () => {
    // When / Then
    expect(weekWindowNotices({ harvestWeekHours: 10, nearResetWeekHours: 100 }, NOW)).toEqual([]);
  });

  it("given the switch off, when the status is built, then the windows keep their values", () => {
    // When / Then
    expect(weekExpiryStatus({ harvestWeekHours: 20, nearResetWeekHours: 10 }, false)).toEqual({
      enabled: false,
      harvestWeekHours: 20,
      nearResetWeekHours: 10,
    });
    expect(weekExpiryActive({ harvestWeekHours: 20 })).toBe(true);
    expect(weekExpiryActive({ harvestWeekHours: 20, weekExpiryEnabled: false })).toBe(false);
  });

  it("given a saved 0 in harvestWeekHours, when a decision runs on a week about to expire, then there is no burn (W7)", () => {
    // Given
    const active = { five: 7, fiveReset: at(3 * HOUR), week: 88, weekReset: at(11 * HOUR) };
    const calm = { five: 20, fiveReset: at(3 * HOUR), week: 20, weekReset: OTHER_FAR };

    // When
    const zero = decide({
      active,
      other: calm,
      config: { thresholdPercent: 85, burnExpiring: true, harvestWeekHours: 0 },
    });
    const on = decide({ active, other: calm, config: { thresholdPercent: 85, burnExpiring: true } });

    // Then
    expect(on.reason).toBe(UnattendedReason.BurnExpiring);
    expect(zero.reason).not.toBe(UnattendedReason.BurnExpiring);
  });
});

/**
 * The worked example of the plan: A is in use (88% of the 5 h window, 70% of the week, which renews in 14 h);
 * B is at 12% and 58% of a week that also renews in 14 h; C is at 30% and 9% of a week that renews in 5 days.
 * The recent pace is 0.25 point per minute.
 */
function workedExample(config: Record<string, unknown>, weekExpiryEnabled?: boolean) {
  const records: AccountRecord[] = ["a", "b", "c"].map((id) => account(id, { class: "work" }));
  const usage = new Map<string, UsageSample>([
    ["a", sample("a", { five: 88, fiveReset: at(3 * HOUR), week: 70, weekReset: at(14 * HOUR) })],
    ["b", sample("b", { five: 12, fiveReset: at(4 * HOUR), week: 58, weekReset: at(14 * HOUR) })],
    ["c", sample("c", { five: 30, fiveReset: at(4 * HOUR), week: 9, weekReset: at(120 * HOUR) })],
  ]);
  const history = [10, 8, 6, 4, 2, 0].map((minutesAgo) =>
    sample("a", {
      five: 88 - 0.25 * minutesAgo,
      fiveReset: at(3 * HOUR),
      week: 70,
      weekReset: at(14 * HOUR),
      measuredAt: new Date(NOW_MS - minutesAgo * MIN).toISOString(),
    }),
  );
  return decideUnattended({
    config: {
      ...configOf({ thresholdPercent: 85, burnExpiring: true, moveToFirstReturn: true, ...config }),
      ...(weekExpiryEnabled === undefined ? {} : { weekExpiryEnabled }),
    },
    views: buildAccountViews(records, stateOf("a", ["b", "c"])),
    activeAccountId: "a",
    usage,
    policy: PROPOSED_POLICY,
    reservations: [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt: null,
    history: new Map([["a", history]]),
  });
}

describe("W4 and the worked example of the plan (accounts A, B and C)", () => {
  it("given a saved 12 (the old default, not a window any more), when the cycle runs, then it is read as 15 and A is kept (burn-expiring)", () => {
    // When
    const decision = workedExample({ harvestWeekHours: 12, nearResetWeekHours: 12 });

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Keep, reason: UnattendedReason.BurnExpiring });
  });

  it("given a 15 h window, when the cycle runs, then A stays until it blocks (burn-expiring) and B is the priority destination", () => {
    // When
    const decision = workedExample({ harvestWeekHours: 15, nearResetWeekHours: 15 });

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Keep, reason: UnattendedReason.BurnExpiring });
    expect(decision.ranking.find((entry) => entry.accountId === "b")?.tier).toBe(DestinationTier.Harvest);
    expect(decision.ranking[0]?.accountId).toBe("b");
  });

  it("given a 10 h window, when the cycle runs, then A leaves by threshold (exit-threshold)", () => {
    // When
    const decision = workedExample({ harvestWeekHours: 10, nearResetWeekHours: 10 });

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Swap, reason: UnattendedReason.ExitThreshold });
  });

  it("given 15 h and only burnExpiring off, when the cycle runs, then it leaves by threshold, to the harvest account B", () => {
    // When
    const decision = workedExample({ harvestWeekHours: 15, nearResetWeekHours: 15, burnExpiring: false });

    // Then
    expect(decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitThreshold,
      to: "b",
    });
    expect(decision.ranking[0]?.tier).toBe(DestinationTier.Harvest);
  });

  it("given 15 h and the switch off (W5), when the cycle runs, then there is no burn and no harvest: the threshold applies and the order is the common one", () => {
    // When
    const decision = workedExample({ harvestWeekHours: 15, nearResetWeekHours: 15 }, false);

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Swap, reason: UnattendedReason.ExitThreshold });
    expect(decision.ranking.some((entry) => entry.tier === DestinationTier.Harvest)).toBe(false);
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["c", "b"]);
    expect(decision.to).toBe("c");
  });

  it("given the switch on, when it is set explicitly, then the decision equals the one without the flag", () => {
    // When / Then
    expect(workedExample({}, true)).toEqual(workedExample({}));
  });
});

describe("W12: the switch is off and the week is the window that limits", () => {
  const week90 = { five: 10, fiveReset: at(3 * HOUR), week: 90, weekReset: at(14 * HOUR) };
  const calm = { five: 20, fiveReset: at(3 * HOUR), week: 20, weekReset: OTHER_FAR };

  it("given 90% of a week renewing in 14 h and nearResetWeekHours 15, when the cycle runs, then it stays near the reset", () => {
    // When
    const decision = decide({
      active: week90,
      other: calm,
      weekExpiryEnabled: false,
      config: { thresholdPercent: 85, burnExpiring: true, harvestWeekHours: 15, nearResetWeekHours: 15 },
    });

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Keep, reason: UnattendedReason.StayNearReset });
  });

  it("given the same case with nearResetWeekHours 10, when the cycle runs, then it swaps by threshold", () => {
    // When
    const decision = decide({
      active: week90,
      other: calm,
      weekExpiryEnabled: false,
      config: { thresholdPercent: 85, burnExpiring: true, harvestWeekHours: 15, nearResetWeekHours: 10 },
    });

    // Then
    expect(decision).toMatchObject({ action: UnattendedAction.Swap, reason: UnattendedReason.ExitThreshold });
  });
});
