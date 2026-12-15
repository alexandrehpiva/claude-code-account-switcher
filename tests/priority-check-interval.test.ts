import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { CheckReason, checkIntervalAfter } from "../src/auto/check-interval.js";
import { isDeliberateKeep, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, evaluate, HOUR, priorityOf } from "./priority-support.js";

const config = defaultAutoConfig();
const FAR_WEEK = at(5 * 24 * HOUR);

describe("check pace while a priority holds the account", () => {
  const scenario = {
    active: "b",
    usage: {
      a: { five: 10, fiveReset: at(4 * HOUR), week: 10, weekReset: FAR_WEEK },
      b: { five: 92, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR_WEEK },
    },
  };

  it("given the account at 92%, when the pace is computed with the default exit, then it is urgent; with the priority's 100% exit it is not", () => {
    // Given
    const { outcome } = evaluate(scenario, priorityOf());
    // When
    const rule = checkIntervalAfter(outcome.decision, config, undefined, undefined);
    const held = checkIntervalAfter(outcome.decision, config, undefined, 100);
    // Then
    expect(outcome.decision.reason).toBe(UnattendedReason.PriorityHold);
    expect(rule.reason).toBe(CheckReason.Urgent);
    expect(held.reason).not.toBe(CheckReason.Urgent);
    expect(held.seconds).toBeGreaterThan(rule.seconds);
  });

  it("given a held account above the threshold, when the stuck alarm asks, then holding counts as a deliberate keep", () => {
    // Given
    const { outcome } = evaluate(scenario, priorityOf());
    // When / Then
    expect(isDeliberateKeep(outcome.decision)).toBe(true);
  });
});
