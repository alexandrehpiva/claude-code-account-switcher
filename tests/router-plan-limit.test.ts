import { describe, expect, it } from "vitest";
import { PlanWindow, readPlanLimit } from "../src/router/plan-limit.js";

const RESET_EPOCH = 1_798_588_800;

describe("router: what counts as a PLAN limit", () => {
  it("given a 429 with claim five_hour and status rejected, when read, then it is a plan limit with the reset time", () => {
    // Given
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-reset": String(RESET_EPOCH),
    };
    // When
    const signal = readPlanLimit(429, headers);
    // Then
    expect(signal?.window).toBe(PlanWindow.FiveHour);
    expect(signal?.resetsAt?.toISOString()).toBe("2026-12-30T00:00:00.000Z");
  });

  it("given a 429 with claim seven_day and no status header, when read, then it is the weekly plan limit", () => {
    // Given / When
    const signal = readPlanLimit(429, { "anthropic-ratelimit-unified-representative-claim": "seven_day" });
    // Then
    expect(signal).toEqual({ window: PlanWindow.SevenDay, resetsAt: null });
  });

  it("given a burst 429 without the unified headers, when read, then it is NOT a plan limit", () => {
    expect(readPlanLimit(429, { "retry-after": "3" })).toBeNull();
  });

  it("given a 429 whose claim is another window (opus, overage), when read, then it is NOT a plan limit of the account", () => {
    for (const claim of ["seven_day_opus", "overage", "seven_day_overage_included", ""]) {
      expect(readPlanLimit(429, { "anthropic-ratelimit-unified-representative-claim": claim })).toBeNull();
    }
  });

  it("given a 429 with unified status allowed or allowed_warning, when read, then it is NOT a block", () => {
    for (const status of ["allowed", "allowed_warning"]) {
      const headers = {
        "anthropic-ratelimit-unified-status": status,
        "anthropic-ratelimit-unified-representative-claim": "five_hour",
      };
      expect(readPlanLimit(429, headers)).toBeNull();
    }
  });

  it("given a 5xx or 200 with the plan headers, when read, then it is never a trigger", () => {
    const headers = {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
    };
    for (const status of [200, 400, 500, 503, 529]) expect(readPlanLimit(status, headers)).toBeNull();
  });

  it("given a header that arrives as a list, when read, then the first value is used", () => {
    // Given / When
    const signal = readPlanLimit(429, {
      "anthropic-ratelimit-unified-representative-claim": ["five_hour", "seven_day"],
      "anthropic-ratelimit-unified-reset": ["not-a-number"],
    });
    // Then
    expect(signal).toEqual({ window: PlanWindow.FiveHour, resetsAt: null });
  });
});
