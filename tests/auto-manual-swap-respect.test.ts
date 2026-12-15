import { describe, expect, it } from "vitest";
import {
  decideUnattended,
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import { at, HOUR, MIN, NOW_MS, OTHER_FAR, sample } from "./auto-decision-support.js";
import { type BalanceSpec, balanceInput } from "./balance-support.js";

const SECONDS_16 = 16_000;
const manual = (agoMs: number, minutes = 30) => ({ at: new Date(NOW_MS - agoMs), minutes });

/** The input of the decision, 16 s after a manual swap (the swap is also the last swap of the vault). */
function after16s(spec: Omit<BalanceSpec, "lastSwapMinutesAgo">, minutes: number | null): UnattendedInput {
  const input = balanceInput({ ...spec, lastSwapMinutesAgo: SECONDS_16 / MIN });
  return minutes === null ? input : { ...input, manualSwap: manual(SECONDS_16, minutes) };
}

const far = { fiveReset: at(4 * HOUR), weekReset: OTHER_FAR };
const summary = (decision: UnattendedDecision) => `${decision.action}/${decision.reason}`;

describe("M1: respect my manual swap", () => {
  const overThreshold: Omit<BalanceSpec, "lastSwapMinutesAgo"> = {
    active: "a",
    accounts: { a: { five: 90, week: 20, ...far }, b: { five: 10, week: 10, ...far } },
  };

  it("given the knob on for 30 min and a manual swap 20 s ago, when the cycle wants to leave by threshold, then it keeps the account and says why", () => {
    // Given
    const input = { ...after16s(overThreshold, 30), manualSwap: manual(20_000) };

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ManualSwapRespected);
    expect(decision.to).toBeNull();
    expect(decision.message).toContain("keeping the account for 30 more min");
    expect(decision.message).toContain("Held:");
  });

  it("given the same input with the knob off, when it decides, then it leaves as today", () => {
    // Given
    const input = after16s(overThreshold, null);

    // When
    const decision = decideUnattended(input);

    // Then
    expect(summary(decision)).toBe("swap/exit-threshold");
  });

  it("given the knob on and the account blocks, when it decides, then it leaves normally", () => {
    // Given
    const input = after16s(
      {
        active: "a",
        accounts: { a: { five: 100, blocked: true, week: 20, ...far }, b: { five: 10, week: 10, ...far } },
      },
      30,
    );

    // When
    const decision = decideUnattended(input);

    // Then
    expect(summary(decision)).toBe("swap/exit-blocked");
  });

  it("given the knob on and the account is at the ceiling, when it decides, then it leaves normally", () => {
    // Given
    const input = after16s(
      { active: "a", accounts: { a: { five: 98, week: 20, ...far }, b: { five: 10, week: 10, ...far } } },
      30,
    );

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given the knob on and Claude Code just reported a limit, when it decides, then it leaves normally", () => {
    // Given
    const input = { ...after16s(overThreshold, 30), limitHit: true };

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given the knob on and the manual swap is older than the time, when it decides, then the rule has ended", () => {
    // Given
    const input = { ...after16s(overThreshold, 30), manualSwap: manual(31 * MIN) };

    // When / Then
    expect(summary(decideUnattended(input))).toBe("swap/exit-threshold");
  });

  it("given the knob on and the usage pace overflows the account, when it decides, then the projection exit is not held", () => {
    // Given: 70, 76, 82 five minutes apart (1.2 points per minute): it reaches 100% well inside the horizon
    const base = after16s(
      { active: "a", accounts: { a: { five: 84, week: 20, ...far }, b: { five: 10, week: 10, ...far } } },
      30,
    );
    const history = new Map([
      [
        "a",
        [
          sample("a", { five: 72, week: 20, ...far, measuredAt: at(-10 * MIN) }),
          sample("a", { five: 78, week: 20, ...far, measuredAt: at(-5 * MIN) }),
        ],
      ],
    ]);

    // When
    const decision = decideUnattended({ ...base, history });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
  });
});

describe("W10: a harvest right after a manual swap", () => {
  const harvestable: Omit<BalanceSpec, "lastSwapMinutesAgo"> = {
    active: "a",
    accounts: {
      a: { five: 30, week: 20, ...far },
      b: { five: 10, week: 60, fiveReset: at(4 * HOUR), weekReset: at(9 * HOUR) },
    },
  };

  it("given the knob on and a manual swap 20 s ago, when a harvest would be eligible, then it waits the configured time", () => {
    // Given
    const input = { ...after16s(harvestable, 30), manualSwap: manual(20_000) };

    // When
    const decision = decideUnattended(input);

    // Then
    expect(summary(decision)).toBe("keep/manual-swap-respected");
  });

  it("given the knob off, when the harvest is eligible 16 s after the swap, then it moves as today", () => {
    // When
    const decision = decideUnattended(after16s(harvestable, null));

    // Then
    expect(summary(decision)).toBe("swap/harvest-expiring");
  });

  it("given the knob on and the minutes are over, when the harvest is eligible, then it moves", () => {
    // Given
    const input = { ...after16s(harvestable, 30), manualSwap: manual(40 * MIN) };

    // When / Then
    expect(summary(decideUnattended(input))).toBe("swap/harvest-expiring");
  });

  it("given the knob on and the account blocks, when a harvest is eligible, then the block still leaves", () => {
    // Given
    const input = after16s(
      {
        ...harvestable,
        accounts: { ...harvestable.accounts, a: { five: 100, blocked: true, week: 20, ...far } },
      },
      30,
    );

    // When / Then
    expect(summary(decideUnattended(input))).toBe("swap/exit-blocked");
  });
});

describe("the 16 seconds case: a scheduled run wants to move away right after a manual swap", () => {
  const returnPreferred: Omit<BalanceSpec, "lastSwapMinutesAgo"> = {
    active: "a",
    accounts: { a: { five: 20, week: 20, ...far }, b: { five: 5, week: 5, ...far } },
    classes: { a: "personal", b: "work" },
    config: { minMinutesBetweenSwaps: 0 },
  };

  it.each([
    [
      "the threshold",
      {
        active: "a",
        accounts: { a: { five: 90, week: 20, ...far }, b: { five: 10, week: 10, ...far } },
      } as const,
      "swap/exit-threshold",
    ],
    [
      "the harvest",
      {
        active: "a",
        accounts: {
          a: { five: 30, week: 20, ...far },
          b: { five: 10, week: 60, fiveReset: at(4 * HOUR), weekReset: at(9 * HOUR) },
        },
      } as const,
      "swap/harvest-expiring",
    ],
    ["the return to the preferred class", returnPreferred, "swap/return-preferred"],
  ])(
    "given the knob off, when the run wants to move by %s, then it behaves as today",
    (_name, spec, expected) => {
      // When
      const decision = decideUnattended(after16s(spec, null));

      // Then
      expect(summary(decision)).toBe(expected);
    },
  );

  it.each([
    [
      "the threshold",
      {
        active: "a",
        accounts: { a: { five: 90, week: 20, ...far }, b: { five: 10, week: 10, ...far } },
      } as const,
    ],
    [
      "the harvest",
      {
        active: "a",
        accounts: {
          a: { five: 30, week: 20, ...far },
          b: { five: 10, week: 60, fiveReset: at(4 * HOUR), weekReset: at(9 * HOUR) },
        },
      } as const,
    ],
    ["the return to the preferred class", returnPreferred],
  ])("given the knob on, when the run wants to move by %s, then it keeps the account", (_name, spec) => {
    // When
    const decision = decideUnattended(after16s(spec, 30));

    // Then
    expect(summary(decision)).toBe("keep/manual-swap-respected");
  });
});
