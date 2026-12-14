import { describe, expect, it } from "vitest";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { decide, OTHER_FAR } from "./auto-decision-support.js";

describe("active account that cannot be measured", () => {
  it("given fewer failed runs than the limit, when it decides, then it keeps and does not swap blindly", () => {
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, unmeasuredRounds: 2 });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveNotMeasured);
  });

  it("given the limit of failed runs and a candidate measured in both windows with headroom, when it decides, then it swaps and says why", () => {
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, unmeasuredRounds: 3 });

    // Then
    expect(decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitUnmeasured,
      to: "b",
    });
    expect(decision.message).toContain("could not be measured in 3 runs in a row");
  });

  it("given the limit of failed runs and a candidate whose week was not measured, when it decides, then it keeps", () => {
    // When
    const decision = decide({
      active: {},
      activeUnmeasured: true,
      unmeasuredRounds: 5,
      other: { five: 0, week: null },
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveNotMeasured);
  });

  it("given the limit of failed runs and the only candidate with a week at 100%, when it decides, then it keeps (an exhausted account is not free)", () => {
    // When
    const decision = decide({
      active: {},
      activeUnmeasured: true,
      unmeasuredRounds: 5,
      other: { five: 0, week: 100, weekReset: OTHER_FAR },
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });
});

describe("candidate with the week unknown", () => {
  it("given the active account over the threshold and a candidate whose week is unknown, when it decides, then the candidate is not chosen", () => {
    // When
    const decision = decide({ active: { five: 95 }, other: { five: 0, week: null } });

    // Then
    expect(decision.to).toBeNull();
    expect(decision.excluded.map((entry) => entry.accountId)).toEqual(["b"]);
  });
});
