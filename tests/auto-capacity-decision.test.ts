import { describe, expect, it } from "vitest";
import { type BurnProfile, RatioSource } from "../src/auto/capacity.js";
import { swapDoneText } from "../src/auto/messages.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { decideCapacity, risingHistory } from "./auto-capacity-support.js";
import { at, DAY, HOUR, NOW } from "./auto-decision-support.js";
import { account } from "./integration-support.js";

const FIVE_RESET = at(2 * HOUR);
const WEEK_RESET = at(3 * DAY);
const OTHER_WEEK = at(5 * DAY);

/** Fifteen agents on a Pro account: 91% now, rising 6 points per minute for 10 minutes. */
function incidentSpec(
  extra: Partial<Parameters<typeof decideCapacity>[0]> = {},
): Parameters<typeof decideCapacity>[0] {
  return {
    active: "pro-a",
    accounts: [
      { id: "pro-a", plan: "pro", win: { five: 91, fiveReset: FIVE_RESET, week: 30, weekReset: WEEK_RESET } },
      // The emptiest by percentage, but a small window that expires first
      { id: "pro-b", plan: "pro", win: { five: 20, fiveReset: at(HOUR), week: 5, weekReset: OTHER_WEEK } },
      // A window five times larger, fuller by percentage
      {
        id: "max-c",
        plan: "max",
        win: { five: 40, fiveReset: at(3 * HOUR), week: 30, weekReset: OTHER_WEEK },
      },
    ],
    history: risingHistory(91, 6, 10, FIVE_RESET, WEEK_RESET),
    lastSwapMinutesAgo: 45,
    ...extra,
  };
}

describe("destination by remaining capacity", () => {
  it("given fifteen agents and an emptier small-window account, when the active leaves, then it picks the larger window that lasts and names the skipped one", () => {
    // When
    const decision = decideCapacity(incidentSpec());
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("max-c");
    expect(decision.toRunway?.minutes).toBeCloseTo(40, 5);
    expect(decision.followUpSoon).toBe(false);
    expect(decision.message).toContain("It should last about 40 min under the current load.");
    expect(decision.message).toContain(
      "Skipped for a short runway under the current load: pro-b (about 11 min).",
    );
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["max-c", "pro-b"]);
    expect(decision.ranking[1]?.runway?.minutes).toBeCloseTo(10.67, 1);
    expect(decision.ranking[0]?.runway?.source).toBe(RatioSource.PlanPrior);
  });

  it("given the same case without history, when the active leaves, then there is no load, the order stays by deadline and no runway is claimed", () => {
    // When
    const decision = decideCapacity(incidentSpec({ history: [] }));
    // Then
    expect(decision.to).toBe("pro-b");
    expect(decision.toRunway).toBeNull();
    expect(decision.message).not.toContain("under the current load");
  });

  it("given a lower minimum runway, when the small-window account would last long enough, then the deadline order is kept", () => {
    // When
    const decision = decideCapacity(incidentSpec({ config: { minRunwayMinutes: 5 } }));
    // Then
    expect(decision.to).toBe("pro-b");
    expect(decision.message).not.toContain("Skipped");
  });

  it("given a capacity weight in auto.json, when the account is much larger than its plan suggests, then the override decides the runway", () => {
    // When: pro-b declared 10 times the size of pro-a
    const decision = decideCapacity(
      incidentSpec({ config: { capacityWeights: { "pro-a": 1, "pro-b": 10 } } }),
    );
    // Then: pro-b keeps the first place; at 10 times the size it would take 107 min to fill, past its reset in 60 min
    expect(decision.to).toBe("pro-b");
    expect(decision.toRunway?.source).toBe(RatioSource.Override);
    expect(decision.toRunway?.minutes).toBeNull();
    expect(decision.message).toContain("It is not expected to run out under the current load");
  });

  it("given learned burn profiles on both accounts, when they disagree with the plan labels, then the learned ratio decides", () => {
    // Given: the active burns 6 pp/min, pro-b only 1 pp/min for the same work: it is six times larger
    const profile = (p90: number): BurnProfile => ({
      peakPerMinute: p90 * 2,
      p90PerMinute: p90,
      observations: 20,
      updatedAt: NOW,
    });
    // When
    const decision = decideCapacity(
      incidentSpec({
        burnProfiles: new Map([
          ["pro-a", profile(6)],
          ["pro-b", profile(1)],
        ]),
      }),
    );
    // Then
    expect(decision.to).toBe("pro-b");
    expect(decision.toRunway?.source).toBe(RatioSource.Learned);
    expect(decision.toRunway?.ratio).toBeCloseTo(1 / 6, 5);
  });

  it("given no candidate that lasts the minimum, when the active leaves, then it still swaps to the longest, warns and asks for a follow-up", () => {
    // Given: a load so heavy (30 points per minute pessimistic) that nobody lasts 15 min
    const spec = incidentSpec({ history: risingHistory(91, 24, 3, FIVE_RESET, WEEK_RESET) });
    // When
    const decision = decideCapacity(spec);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("max-c");
    expect(decision.followUpSoon).toBe(true);
    expect(decision.toRunway?.minutes).toBeCloseTo(10, 5);
    expect(decision.message).toContain("Warning: no candidate lasts 15 min under the current load");
    expect(decision.message).toContain("it will last about 10 min under the current load");
    expect(decision.message).toContain("Checking again soon.");
  });

  it("given a swap that is short on runway, when the notification is written, then it says how long it will last", () => {
    // Given
    const decision = decideCapacity(
      incidentSpec({ history: risingHistory(91, 24, 3, FIVE_RESET, WEEK_RESET) }),
    );
    const views = buildAccountViews(
      [account("pro-a", { class: "work", plan: "pro" }), account("max-c", { class: "work", plan: "max" })],
      { ...stateStub() },
    );
    // When
    const text = swapDoneText(views, decision);
    // Then
    expect(text).toContain("it will last about 10 min under the current load");
    expect(text).toContain("I will check again soon");
  });

  it("given a swap with enough runway, when the notification is written, then there is no warning", () => {
    // Given
    const decision = decideCapacity(incidentSpec());
    const views = buildAccountViews([account("pro-a", { class: "work" })], { ...stateStub() });
    // Then
    expect(swapDoneText(views, decision)).not.toContain("under the current load");
  });

  it("given a harvestable account that would not last under the load, when deciding, then it is not harvested", () => {
    // Given: a calm active account (flat), a candidate with 6% left in a week that resets in 6 h, and a profile of heavy bursts
    const spec = {
      active: "work-a",
      accounts: [
        { id: "work-a", win: { five: 40, fiveReset: FIVE_RESET, week: 40, weekReset: WEEK_RESET } },
        { id: "work-b", win: { five: 10, fiveReset: at(3 * HOUR), week: 94, weekReset: at(6 * HOUR) } },
      ],
      history: risingHistory(40, 2, 10, FIVE_RESET, WEEK_RESET, 40),
      lastSwapMinutesAgo: 120,
    } as const;
    // When
    const decision = decideCapacity(spec);
    // Then: 6% of the week at 2.5 points/min of weekly load would be a few minutes; with no weekly rate there is no bound
    expect(decision.reason).toBe(UnattendedReason.HarvestExpiring);
    // And with a weekly rate heavy enough to exhaust the leftover in minutes it is not harvested
    const heavy = decideCapacity({
      ...spec,
      history: risingHistory(40, 2, 10, FIVE_RESET, WEEK_RESET).map((win, index) => ({
        ...win,
        week: 40 - 3 * (10 - index),
      })),
    });
    expect(heavy.reason).not.toBe(UnattendedReason.HarvestExpiring);
  });
});

function stateStub() {
  return {
    version: 1 as const,
    activeAccountId: "pro-a",
    accounts: {},
    lastSwap: null,
    history: [],
  } as unknown as Parameters<typeof buildAccountViews>[1];
}
