// Runway when the active account shows no load (stopped at the ceiling, blocked, idle): see docs/SMART-SWAP.md,
// "Capacity and runway". Incident of 9 Dec: a swap to a small Pro window promised 12 h and it filled in 18 min.
import { describe, expect, it } from "vitest";
import { autoConfigSchema, DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE } from "../src/auto/auto-config.js";
import { type BurnProfile, LoadSource } from "../src/auto/capacity.js";
import { swapDoneText } from "../src/auto/messages.js";
import { UnattendedAction } from "../src/auto/unattended-decision.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { decideCapacity, risingHistory } from "./auto-capacity-support.js";
import { at, DAY, HOUR, MIN, NOW } from "./auto-decision-support.js";
import { account } from "./integration-support.js";

const ACTIVE_RESET = at(30 * MIN);
const WEEK_RESET = at(3 * DAY);
const OTHER_WEEK = at(5 * DAY);
const OPEN = ["/home/fake/projects/app"];

function profile(p90: number, observations: number): BurnProfile {
  return { peakPerMinute: p90 * 1.5, p90PerMinute: p90, observations, updatedAt: NOW };
}

/** A Max account stopped at 97% (flat history) with agents open, and a Pro account just reset. */
function stalledSpec(
  extra: Partial<Parameters<typeof decideCapacity>[0]> = {},
  others: Parameters<typeof decideCapacity>[0]["accounts"] = [],
): Parameters<typeof decideCapacity>[0] {
  return {
    active: "max-a",
    accounts: [
      // The week at 93% resets in days, so the 5 h reset in 30 min does not pin the account: it leaves at the ceiling
      {
        id: "max-a",
        plan: "max",
        win: { five: 97, fiveReset: ACTIVE_RESET, week: 93, weekReset: WEEK_RESET },
      },
      {
        id: "pro-b",
        plan: "pro",
        class: "personal",
        win: { five: 0, fiveReset: at(5 * HOUR), week: 20, weekReset: OTHER_WEEK },
      },
      ...others,
    ],
    history: risingHistory(97, 0, 10, ACTIVE_RESET, WEEK_RESET, 93),
    lastSwapMinutesAgo: 40,
    folders: OPEN,
    ...extra,
  };
}

const MAX_C = {
  id: "max-c",
  plan: "max",
  win: { five: 20, fiveReset: at(3 * HOUR), week: 70, weekReset: OTHER_WEEK },
} as const;

describe("runway when the active account shows no load", () => {
  it("given a candidate with its own profile of 8 points per minute, when the active is stopped at the ceiling, then the runway comes from that profile", () => {
    // Given
    const spec = stalledSpec({ burnProfiles: new Map([["pro-b", profile(8, 8)]]) });
    // When
    const decision = decideCapacity(spec);
    // Then: 100 / 8 = 12.5 min, in the candidate's own points (the Max-to-Pro ratio must not shrink it)
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("pro-b");
    expect(decision.toRunway?.loadSource).toBe(LoadSource.CandidateProfile);
    expect(decision.toRunway?.minutes).toBeCloseTo(12.5, 5);
    expect(decision.toRunway?.loadPerMinute).toBeCloseTo(8, 5);
  });

  it("given only the candidate's profile is short, when a larger account exists, then the load is not sent to the small window", () => {
    // Given
    const spec = stalledSpec({ burnProfiles: new Map([["pro-b", profile(8, 8)]]) }, [MAX_C]);
    // When
    const decision = decideCapacity(spec);
    // Then
    expect(decision.to).toBe("max-c");
    expect(decision.followUpSoon).toBe(false);
    expect(decision.message).toContain(
      "Skipped for a short runway at the estimated load: pro-b (about 13 min)",
    );
  });

  it("given the Pro window is the only one that serves, when the swap is decided, then the message gives the origin and a short time and asks for a follow-up", () => {
    // Given
    const decision = decideCapacity(stalledSpec({ burnProfiles: new Map([["pro-b", profile(8, 8)]]) }));
    // Then
    expect(decision.followUpSoon).toBe(true);
    expect(decision.message).toContain("estimated from its own recent burn (about 8 points per minute)");
    expect(decision.message).toContain("it will last about 13 min");
    expect(decision.message).not.toContain("12 h");
    expect(decision.message).not.toContain("under the current load;");
  });

  it("given a candidate profile with two observations and an active profile with two, when the load is unknown, then the active profile converted by the ratio is used", () => {
    // Given: the Max burns 1 point per minute; a Pro window is 5 times smaller, so 5 points per minute there
    const spec = stalledSpec({
      burnProfiles: new Map([
        ["max-a", profile(1, 2)],
        ["pro-b", profile(8, 2)],
      ]),
    });
    // When
    const decision = decideCapacity(spec);
    // Then
    expect(decision.toRunway?.loadSource).toBe(LoadSource.ActiveProfile);
    expect(decision.toRunway?.loadPerMinute).toBeCloseTo(5, 5);
    expect(decision.toRunway?.minutes).toBeCloseTo(20, 5);
    expect(decision.message).toContain("estimated from the recent burn of the account it replaces");
  });

  it("given no profile at all and agents open, when the active is stopped at the ceiling, then the conservative floor judges the candidate", () => {
    // When
    const decision = decideCapacity(stalledSpec());
    // Then: 1 point per minute on a window at 0% = 100 min, labelled as an assumption
    expect(decision.toRunway?.loadSource).toBe(LoadSource.DefaultFloor);
    expect(decision.toRunway?.minutes).toBeCloseTo(100, 5);
    expect(decision.message).toContain("conservative assumed load of 1 points per minute");
  });

  it("given a candidate already at 90%, when the floor applies, then it counts as short instead of being called safe", () => {
    // Given
    const spec = stalledSpec();
    const crowded = {
      ...spec,
      accounts: spec.accounts.map((item) =>
        item.id === "pro-b" ? { ...item, win: { ...item.win, five: 90 } } : item,
      ),
    };
    // When
    const decision = decideCapacity(crowded);
    // Then: 10 min at the floor, below the 15 min minimum, and nobody else exists
    expect(decision.toRunway?.minutes).toBeCloseTo(10, 5);
    expect(decision.followUpSoon).toBe(true);
    expect(decision.message).toContain("Warning: no candidate is estimated to last 15 min");
  });

  it("given a floor configured to 0, when the load is unknown, then no runway is estimated", () => {
    // When
    const decision = decideCapacity(stalledSpec({ config: { unknownLoadPercentPerMinute: 0 } }));
    // Then
    expect(decision.toRunway?.loadSource).toBe(LoadSource.Measured);
    expect(decision.toRunway?.minutes).toBeNull();
    expect(decision.message).not.toContain("estimated from");
    expect(decision.followUpSoon).toBe(false);
  });

  it("given a higher floor in auto.json, when the load is unknown, then the candidate is judged at that pace", () => {
    // When
    const decision = decideCapacity(stalledSpec({ config: { unknownLoadPercentPerMinute: 4 } }));
    // Then
    expect(decision.toRunway?.minutes).toBeCloseTo(25, 5);
  });

  it("given no open sessions, when the active account is idle, then the floor does not invent a risk", () => {
    // When
    const decision = decideCapacity(stalledSpec({ folders: [] }));
    // Then
    expect(decision.toRunway?.minutes ?? null).toBeNull();
    expect(decision.message).not.toContain("estimated from");
    expect(decision.followUpSoon).toBe(false);
  });

  it("given the open sessions could not be listed, when the load is unknown, then the floor still applies", () => {
    // When: with the sessions unknown only the preferred class is a candidate
    const decision = decideCapacity(stalledSpec({ folders: [], foldersUnknown: true }, [MAX_C]));
    // Then: 80 points of room at the floor of 1 point per minute (same plan on both sides)
    expect(decision.to).toBe("max-c");
    expect(decision.toRunway?.loadSource).toBe(LoadSource.DefaultFloor);
    expect(decision.toRunway?.minutes).toBeCloseTo(80, 5);
  });

  it("given a measured rising load, when a candidate has its own profile, then the measured load wins", () => {
    // Given: the active rises 2 points per minute; the profile of the candidate says 8
    const spec = stalledSpec({
      history: risingHistory(97, 2, 10, ACTIVE_RESET, WEEK_RESET, 93),
      burnProfiles: new Map([["pro-b", profile(8, 8)]]),
    });
    // When
    const decision = decideCapacity(spec);
    // Then
    expect(decision.toRunway?.loadSource).toBe(LoadSource.Measured);
  });

  it("given a swap estimated from the floor, when the notification is written, then it does not promise a long duration", () => {
    // Given
    const decision = decideCapacity(stalledSpec({ burnProfiles: new Map([["pro-b", profile(8, 8)]]) }));
    const views = buildAccountViews(
      [
        account("max-a", { class: "work", plan: "max" }),
        account("pro-b", { class: "personal", plan: "pro" }),
      ],
      { version: 1, activeAccountId: "max-a", accounts: {} } as never,
    );
    // When
    const text = swapDoneText(views, decision);
    // Then
    expect(text).toContain("estimated from its own recent burn");
    expect(text).toContain("about 13 min");
    expect(text).toContain("I will check again soon");
  });
});

describe("unknownLoadPercentPerMinute in auto.json", () => {
  const base = { version: 1, enabled: true, unattended: true, authorizedBy: null, authorizedAt: null };

  it("given a file without the field, when it is parsed, then the default is 1 point per minute", () => {
    expect(autoConfigSchema.parse(base).unknownLoadPercentPerMinute).toBe(
      DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE,
    );
    expect(DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE).toBe(1);
  });

  it("given a valid value or zero, when it is parsed, then it is kept", () => {
    expect(
      autoConfigSchema.parse({ ...base, unknownLoadPercentPerMinute: 2.5 }).unknownLoadPercentPerMinute,
    ).toBe(2.5);
    expect(
      autoConfigSchema.parse({ ...base, unknownLoadPercentPerMinute: 0 }).unknownLoadPercentPerMinute,
    ).toBe(0);
  });

  it("given a negative or non-numeric value, when it is parsed, then it is rejected", () => {
    expect(autoConfigSchema.safeParse({ ...base, unknownLoadPercentPerMinute: -1 }).success).toBe(false);
    expect(autoConfigSchema.safeParse({ ...base, unknownLoadPercentPerMinute: "fast" }).success).toBe(false);
  });
});
