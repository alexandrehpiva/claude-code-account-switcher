import { describe, expect, it } from "vitest";
import { PriorityEndReason, PriorityPhase, PriorityWaitKind } from "../src/auto/priority-store.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, evaluate, HOUR, MIN, priorityOf } from "./priority-support.js";

const FAR_WEEK = at(5 * 24 * HOUR);
const calm = { five: 10, fiveReset: at(4 * HOUR), week: 10, weekReset: FAR_WEEK };

describe("priority decision: holding the account", () => {
  it("given the priority account at 92% with a lighter account free, when evaluated, then it is kept and the default would have left (P2)", () => {
    // Given
    const scenario = {
      active: "b",
      usage: { a: calm, b: { five: 92, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR_WEEK }, c: calm },
    };
    // When
    const { base, outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(base.action).toBe(UnattendedAction.Swap);
    expect(outcome.decision.action).toBe(UnattendedAction.Keep);
    expect(outcome.decision.reason).toBe(UnattendedReason.PriorityHold);
    expect(outcome.reason).toBe(UnattendedReason.PriorityHold);
    expect(outcome.phase?.phase).toBe(PriorityPhase.Holding);
    expect(outcome.end).toBeNull();
  });

  it.each([
    [
      "the week resets soon (burn and near-reset rules)",
      { five: 50, fiveReset: at(HOUR), week: 90, weekReset: at(3 * HOUR) },
    ],
    ["the 5 h window is at the ceiling", { five: 98, fiveReset: at(HOUR), week: 20, weekReset: FAR_WEEK }],
    ["the week is at 98%", { five: 30, fiveReset: at(HOUR), week: 98, weekReset: FAR_WEEK }],
  ])(
    "given %s, when evaluated with a recent swap and a limit report, then the account is still held",
    (_name, win) => {
      // Given
      const scenario = {
        active: "b",
        usage: { a: calm, b: win, c: calm },
        lastSwapMinutesAgo: 2,
        limitHit: true,
      };
      // When
      const { outcome } = evaluate(scenario, priorityOf());
      // Then
      expect(outcome.decision.reason).toBe(UnattendedReason.PriorityHold);
    },
  );

  it("given the 5 h window renews during the term, when evaluated, then the account stays and the term is untouched", () => {
    // Given
    const scenario = {
      active: "b",
      usage: { a: calm, b: { five: 100, fiveReset: at(-MIN), week: 40, weekReset: FAR_WEEK }, c: calm },
    };
    const priority = priorityOf();
    // When
    const { outcome } = evaluate(scenario, priority);
    // Then
    expect(outcome.decision.reason).toBe(UnattendedReason.PriorityHold);
    expect(outcome.end).toBeNull();
  });

  it("given the account has no measurement, when evaluated, then it is kept without deciding blindly", () => {
    // Given
    const scenario = { active: "b", usage: { a: calm, b: { five: null, week: null }, c: calm } };
    // When
    const { outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(outcome.decision.action).toBe(UnattendedAction.Keep);
    expect(outcome.end).toBeNull();
  });
});

describe("priority decision: relaying and returning", () => {
  it("given the priority account blocked on the 5 h window with deadline and week left, when evaluated, then the default chooses and the phase is relaying with the return time (P3)", () => {
    // Given
    const scenario = {
      active: "b",
      usage: {
        a: calm,
        b: { five: 100, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR_WEEK, blocked: true },
        c: calm,
      },
    };
    // When
    const { base, outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(base.reason).toBe(UnattendedReason.ExitBlocked);
    expect(outcome.decision).toEqual(base);
    expect(outcome.reason).toBeNull();
    expect(outcome.phase).toMatchObject({
      phase: PriorityPhase.Relaying,
      relayingTo: base.to,
      returnAt: at(2 * HOUR),
    });
    expect(outcome.end).toBeNull();
  });

  it("given it is relaying and its window reopened, when evaluated a few minutes after the last swap, then the slot goes back at once (P4)", () => {
    // Given
    const scenario = {
      active: "c",
      usage: {
        a: calm,
        b: { five: 100, fiveReset: at(-MIN), week: 40, weekReset: FAR_WEEK },
        c: { five: 30, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR_WEEK },
      },
      lastSwapMinutesAgo: 5,
    };
    const priority = priorityOf({ phase: PriorityPhase.Relaying, relayingTo: "c", returnAt: at(-MIN) });
    // When
    const { base, outcome } = evaluate(scenario, priority);
    // Then
    expect(base.action).toBe(UnattendedAction.Keep);
    expect(outcome.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.PriorityReturn,
      from: "c",
      to: "b",
    });
    expect(outcome.reason).toBe(UnattendedReason.PriorityReturn);
  });

  it("given it is relaying and its window is still full, when evaluated, then it keeps relaying and does not return", () => {
    // Given
    const scenario = {
      active: "c",
      usage: {
        a: calm,
        b: { five: 100, fiveReset: at(HOUR), week: 40, weekReset: FAR_WEEK, blocked: true },
        c: calm,
      },
    };
    const priority = priorityOf({
      phase: PriorityPhase.Relaying,
      relayingTo: "c",
      returnAt: at(HOUR),
      phaseSince: at(-HOUR),
    });
    // When
    const { outcome } = evaluate(scenario, priority);
    // Then
    expect(outcome.decision.reason).not.toBe(UnattendedReason.PriorityReturn);
    expect(outcome.phase).toMatchObject({
      phase: PriorityPhase.Relaying,
      relayingTo: "c",
      phaseSince: at(-HOUR),
    });
  });

  it("given a stop-at of 99 and the 5 h window at 99.4%, when evaluated, then the account is let go like a full one", () => {
    // Given
    const scenario = {
      active: "b",
      usage: { a: calm, b: { five: 99.4, fiveReset: at(HOUR), week: 40, weekReset: FAR_WEEK }, c: calm },
    };
    // When
    const { outcome } = evaluate(scenario, priorityOf({ stopAtPercent: 99 }));
    // Then
    expect(outcome.phase?.phase).toBe(PriorityPhase.Relaying);
    expect(outcome.phase?.returnAt).toBe(at(HOUR));
  });
});

describe("priority decision: how it ends", () => {
  it.each([
    ["the week at 99.5%", { five: 20, fiveReset: at(HOUR), week: 99.5, weekReset: FAR_WEEK }],
    ["the week blocked", { five: 20, fiveReset: at(HOUR), week: 100, weekReset: FAR_WEEK, blocked: true }],
  ])(
    "given %s, when evaluated, then it ends as week-exhausted and the default decides (P5)",
    (_name, win) => {
      // Given
      const scenario = { active: "b", usage: { a: calm, b: win, c: calm } };
      // When
      const { base, outcome } = evaluate(scenario, priorityOf());
      // Then
      expect(outcome.end).toBe(PriorityEndReason.WeekExhausted);
      expect(outcome.decision).toEqual(base);
      expect(outcome.phase).toBeNull();
    },
  );

  it("given the term passed while the account is above the threshold, when evaluated, then it ends as expired and the default leaves in the same evaluation (P6)", () => {
    // Given
    const scenario = {
      active: "b",
      usage: { a: calm, b: { five: 92, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR_WEEK }, c: calm },
    };
    // When
    const { outcome } = evaluate(scenario, priorityOf({ until: at(-MIN) }));
    // Then
    expect(outcome.end).toBe(PriorityEndReason.Expired);
    expect(outcome.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitThreshold,
      from: "b",
    });
  });

  it("given the term passed while the account is in the slot with room, when evaluated, then nothing swaps back", () => {
    // Given
    const scenario = { active: "c", usage: { a: calm, b: calm, c: calm } };
    // When
    const { outcome } = evaluate(scenario, priorityOf({ until: at(-MIN) }));
    // Then
    expect(outcome.end).toBe(PriorityEndReason.Expired);
    expect(outcome.decision.action).toBe(UnattendedAction.Keep);
  });

  it.each([
    ["the account left the vault", { notInVault: ["b"] }, PriorityEndReason.LoginInvalid],
    [
      "the folder is logged in as another account",
      { identityChanged: ["b"] },
      PriorityEndReason.LoginInvalid,
    ],
    ["the account was removed", { removed: ["b"] }, PriorityEndReason.AccountRemoved],
  ])(
    "given %s, when evaluated, then the priority ends with the right reason and never holds the slot (P7)",
    (_name, extra, reason) => {
      // Given
      const scenario = { active: "a", usage: { a: calm, b: calm, c: calm }, ...extra };
      // When
      const { outcome } = evaluate(scenario, priorityOf());
      // Then
      expect(outcome.end).toBe(reason);
      expect(outcome.decision.reason).not.toBe(UnattendedReason.PriorityHold);
    },
  );
});

describe("priority decision: hard limits above the priority", () => {
  it("given the guard is paused and the account is not in the slot, when evaluated, then it waits for the guard and does not swap (P8)", () => {
    // Given
    const scenario = { active: "c", usage: { a: calm, b: calm, c: calm } };
    // When
    const { outcome } = evaluate(scenario, priorityOf(), true);
    // Then
    expect(outcome.decision.action).toBe(UnattendedAction.Keep);
    expect(outcome.phase).toMatchObject({
      phase: PriorityPhase.Waiting,
      waiting: { kind: PriorityWaitKind.Guard },
    });
    expect(outcome.end).toBeNull();
  });

  it("given a folder the policy denies to the account, when evaluated, then it waits with the folder and the default decision stands (P9)", () => {
    // Given
    const scenario = {
      active: "c",
      usage: { a: calm, b: calm, c: calm },
      classes: { b: "personal" as const },
      folders: ["/home/fake/work/client"],
    };
    // When
    const { base, outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(outcome.decision).toEqual(base);
    expect(outcome.reason).toBe(UnattendedReason.PriorityBlockedByFolder);
    expect(outcome.phase?.phase).toBe(PriorityPhase.Waiting);
    expect(outcome.phase?.waiting?.kind).toBe(PriorityWaitKind.Folder);
    expect(outcome.phase?.waiting?.detail).toContain("policy");
  });

  it("given the account is reserved by another holder, when evaluated, then it waits as reserved", () => {
    // Given
    const scenario = {
      active: "c",
      usage: { a: calm, b: calm, c: calm },
      reservations: [{ accountId: "b", holder: "agent", reason: "a session", expiresAt: at(HOUR) }],
    };
    // When
    const { outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(outcome.phase?.waiting?.kind).toBe(PriorityWaitKind.Reserved);
    expect(outcome.decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the wait is over (folder no longer open), when evaluated, then the account enters", () => {
    // Given
    const scenario = { active: "c", usage: { a: calm, b: calm, c: calm } };
    const waiting = priorityOf({
      phase: PriorityPhase.Waiting,
      waiting: { kind: PriorityWaitKind.Folder, detail: "x" },
    });
    // When
    const { outcome } = evaluate(scenario, waiting);
    // Then
    expect(outcome.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.PriorityEnter,
      to: "b",
    });
  });
});

describe("priority decision: the week that expires elsewhere (W9)", () => {
  const expiring = { five: 10, fiveReset: at(4 * HOUR), week: 60, weekReset: at(6 * HOUR) };

  it("given the priority holds the account and another week expires in 6 h with 40% left, when evaluated, then nothing is harvested and the status names it", () => {
    // Given
    const scenario = {
      active: "b",
      usage: { b: { five: 20, fiveReset: at(HOUR), week: 30, weekReset: FAR_WEEK }, c: calm, d: expiring },
    };
    // When
    const { base, outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(base.reason).not.toBe(UnattendedReason.PriorityHold);
    expect(outcome.decision.reason).toBe(UnattendedReason.PriorityHold);
    expect(outcome.expiringElsewhere).toEqual({
      accountId: "d",
      weekLeftPercent: 40,
      resetsAt: at(6 * HOUR),
    });
  });

  it("given the priority account is relaying, when the default picks the replacement, then the account with the expiring week comes first", () => {
    // Given
    const scenario = {
      active: "b",
      usage: {
        b: { five: 100, fiveReset: at(2 * HOUR), week: 30, weekReset: FAR_WEEK, blocked: true },
        c: calm,
        d: expiring,
      },
    };
    // When
    const { outcome } = evaluate(scenario, priorityOf());
    // Then
    expect(outcome.decision).toMatchObject({ action: UnattendedAction.Swap, to: "d" });
    expect(outcome.phase).toMatchObject({ phase: PriorityPhase.Relaying, relayingTo: "d" });
  });
});

describe("priority decision: no priority", () => {
  it("given no priority, when evaluated, then the default decision comes back untouched", () => {
    // Given
    const scenario = { active: "a", usage: { a: calm, b: calm } };
    // When
    const { base, outcome } = evaluate(scenario, null);
    // Then
    expect(outcome).toEqual({
      decision: base,
      reason: null,
      end: null,
      phase: null,
      expiringElsewhere: null,
    });
  });
});
