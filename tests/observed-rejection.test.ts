import { describe, expect, it } from "vitest";
import {
  applyObservedRejections,
  nextObservedRejections,
  ObservedWindow,
} from "../src/auto/observed-rejection.js";
import { UnattendedAction } from "../src/auto/unattended-decision.js";
import { at, DAY, decide, FAR, HOUR, NOW, OTHER_FAR, sample } from "./auto-decision-support.js";

const NOW_DATE = new Date(NOW);
const RESET = FAR;

describe("observed rejection", () => {
  it("given a usage limit while /usage still shows 91%, when the next reading repeats that 91% on the same reset, then the hold stays and the decision leaves for the account that is still answering", () => {
    // Given: the active account was refused, but the meter still says 9% headroom; the other account is fuller and has not been refused.
    const raw = sample("a", { five: 91, fiveReset: RESET, week: 20, weekReset: OTHER_FAR });
    const first = nextObservedRejections({
      previous: [],
      now: NOW_DATE,
      limitAccountId: "a",
      limitResetsAt: RESET,
      limitWindow: ObservedWindow.FiveHour,
      thresholdPercent: 85,
      samples: [raw],
    });
    const later = sample("a", {
      five: 91,
      fiveReset: RESET,
      week: 20,
      weekReset: OTHER_FAR,
      measuredAt: at(5 * 60_000),
    });

    // When
    const kept = nextObservedRejections({
      previous: first.holds,
      now: new Date(at(5 * 60_000)),
      limitAccountId: null,
      limitResetsAt: null,
      limitWindow: null,
      thresholdPercent: 85,
      samples: [later],
    });
    const overlaid = applyObservedRejections(new Map([["a", later]]), kept.holds, new Date(at(5 * 60_000)));
    const withoutHold = decide({
      active: { five: 91, fiveReset: RESET, week: 20, weekReset: OTHER_FAR },
      other: { five: 97, fiveReset: at(HOUR), week: 20, weekReset: OTHER_FAR },
    });
    const withHold = decide({
      active: {
        five: 91,
        fiveReset: RESET,
        week: 20,
        weekReset: OTHER_FAR,
        blocked: overlaid.get("a")?.blocked,
      },
      other: { five: 97, fiveReset: at(HOUR), week: 20, weekReset: OTHER_FAR },
    });

    // Then: without the hold it stays on the account the meter still calls lighter; with the hold it leaves.
    expect(first.added).toHaveLength(1);
    expect(kept.holds).toEqual(first.holds);
    expect(overlaid.get("a")?.blocked).toBe(true);
    expect(overlaid.get("a")?.fiveHourPercent).toBe(100);
    expect(withoutHold.action).toBe(UnattendedAction.Keep);
    expect(withHold.action).toBe(UnattendedAction.Swap);
    expect(withHold.to).toBe("b");
  });

  it("given a 5 h hold, when the weekly reset is already later, then the hold is not cleared", () => {
    // Given
    const hold = {
      accountId: "a",
      at: NOW,
      until: RESET,
      window: ObservedWindow.FiveHour,
    };
    const reading = sample("a", { five: 91, fiveReset: RESET, week: 75, weekReset: OTHER_FAR });

    // When
    const next = nextObservedRejections({
      previous: [hold],
      now: NOW_DATE,
      limitAccountId: null,
      limitResetsAt: null,
      limitWindow: null,
      thresholdPercent: 85,
      samples: [reading],
    });

    // Then
    expect(next.holds).toEqual([hold]);
  });

  it("given a 5 h hold, when that window's reset moves forward, then the hold drops", () => {
    // Given
    const hold = {
      accountId: "a",
      at: NOW,
      until: RESET,
      window: ObservedWindow.FiveHour,
    };
    const rolled = sample("a", { five: 4, fiveReset: at(4 * DAY), week: 20, weekReset: OTHER_FAR });

    // When
    const next = nextObservedRejections({
      previous: [hold],
      now: new Date(at(HOUR)),
      limitAccountId: null,
      limitResetsAt: null,
      limitWindow: null,
      thresholdPercent: 85,
      samples: [rolled],
    });

    // Then
    expect(next.holds).toEqual([]);
  });

  it("given a window measured at 100%, when there was no transcript, then the hold is remembered until that reset", () => {
    // Given
    const reading = sample("a", {
      five: 100,
      fiveReset: RESET,
      week: 29,
      weekReset: OTHER_FAR,
      blocked: true,
    });

    // When
    const next = nextObservedRejections({
      previous: [],
      now: NOW_DATE,
      limitAccountId: null,
      limitResetsAt: null,
      limitWindow: null,
      thresholdPercent: 85,
      samples: [reading],
    });

    // Then
    expect(next.holds).toEqual([{ accountId: "a", at: NOW, until: RESET, window: ObservedWindow.FiveHour }]);
  });

  it("given a hold and no fresh reading, when the usage map is applied, then the account is blocked instead of falling back to an old free reading", () => {
    // Given
    const hold = {
      accountId: "pessoal",
      at: NOW,
      until: RESET,
      window: ObservedWindow.FiveHour,
    };

    // When
    const usage = applyObservedRejections(new Map(), [hold], NOW_DATE);

    // Then
    expect(usage.get("pessoal")).toMatchObject({
      blocked: true,
      fiveHourPercent: 100,
      fiveHourResetsAt: RESET,
    });
  });

  it("given a limit report while the fresh reading is at 10%, when the hold is updated, then the account is not blocked", () => {
    // Given: a client asked after some limit, and the account still has room.
    const reading = sample("a", { five: 10, fiveReset: RESET, week: 10, weekReset: OTHER_FAR });

    // When
    const next = nextObservedRejections({
      previous: [],
      now: NOW_DATE,
      limitAccountId: "a",
      limitResetsAt: RESET,
      limitWindow: ObservedWindow.FiveHour,
      thresholdPercent: 85,
      samples: [reading],
    });

    // Then
    expect(next.holds).toEqual([]);
  });
});
