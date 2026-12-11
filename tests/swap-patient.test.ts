import { describe, expect, it } from "vitest";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapRefusalCode } from "../src/swap/errors.js";
import { swapPatiently } from "../src/swap/patient-swap.js";
import type { SwapReport } from "../src/swap/swapper.js";

const recentWrite: SwapReport = {
  outcome: SwapOutcome.Refused,
  journalId: null,
  from: "a",
  to: "b",
  messages: ["the slot was written 1 s ago"],
  refusalCode: SwapRefusalCode.RecentSlotWrite,
};
const committed: SwapReport = { ...recentWrite, outcome: SwapOutcome.Committed, messages: [] };
const incoherent: SwapReport = { ...recentWrite, refusalCode: SwapRefusalCode.IncoherentSlot };

function fake(reports: SwapReport[]) {
  const calls: number[] = [];
  return {
    calls,
    swapper: {
      async swap(): Promise<SwapReport> {
        calls.push(calls.length);
        return reports[Math.min(calls.length - 1, reports.length - 1)] as SwapReport;
      },
    },
  };
}

describe("swap that waits for the sessions to stop writing the slot", () => {
  it("given a refusal for a recent write that clears, when it waits, then it retries and commits", async () => {
    // Given
    const { swapper, calls } = fake([recentWrite, recentWrite, committed]);
    const waits: number[] = [];

    // When
    const report = await swapPatiently(swapper, "b", {
      waitMs: 30_000,
      sleep: async (ms) => {
        waits.push(ms);
      },
    });

    // Then
    expect(report.outcome).toBe(SwapOutcome.Committed);
    expect(calls).toHaveLength(3);
    expect(waits).toEqual([2000, 2000]);
  });

  it("given a slot that is written without stopping, when the wait runs out, then it returns the refusal", async () => {
    // Given
    const { swapper, calls } = fake([recentWrite]);

    // When
    const report = await swapPatiently(swapper, "b", { waitMs: 6000, sleep: async () => undefined });

    // Then
    expect(report.outcome).toBe(SwapOutcome.Refused);
    expect(calls).toHaveLength(4);
  });

  it("given no wait, when the swap is refused for a recent write, then there is exactly one attempt", async () => {
    // Given
    const { swapper, calls } = fake([recentWrite]);

    // When
    await swapPatiently(swapper, "b", { waitMs: 0, sleep: async () => undefined });

    // Then
    expect(calls).toHaveLength(1);
  });

  it("given another kind of refusal, when it waits, then it is returned at once", async () => {
    // Given
    const { swapper, calls } = fake([incoherent]);

    // When
    const report = await swapPatiently(swapper, "b", { waitMs: 30_000, sleep: async () => undefined });

    // Then
    expect(report.refusalCode).toBe(SwapRefusalCode.IncoherentSlot);
    expect(calls).toHaveLength(1);
  });
});
