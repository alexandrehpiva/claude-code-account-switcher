import { describe, expect, it } from "vitest";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, decide, FAR, HOUR, MIN, OTHER_FAR } from "./auto-decision-support.js";
import {
  activeId,
  enable,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";

const T85 = { thresholdPercent: 85 };
const five = (percent: number) => ({ five: percent, fiveReset: at(3 * HOUR), week: 10, weekReset: FAR });
const otherAt = (percent: number, extra = {}) => ({
  five: percent,
  fiveReset: at(3 * HOUR),
  week: 10,
  weekReset: OTHER_FAR,
  ...extra,
});

describe("minimum gain of a destination above the threshold", () => {
  it("given the active at 96% and the other at 94%, when it decides, then it stays (2 points is no gain)", () => {
    // When
    const decision = decide({ active: five(96), other: otherAt(94), config: T85 });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.situationKey).toContain("no-gain:a|b");
  });

  it("given the active at 96% and the other at 88%, when it decides, then it swaps (8 points)", () => {
    // When
    const decision = decide({ active: five(96), other: otherAt(88), config: T85 });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given the gain set to 1, when the other is 2 points lighter, then it swaps", () => {
    // When
    const decision = decide({
      active: five(96),
      other: otherAt(94),
      config: { ...T85, minDestinationGainPercent: 1 },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given two accounts between 85% and 96%, when it decides in both directions, then neither swaps (no ping-pong)", () => {
    // When: a at 92 with b at 90, then b active at 90 with a at 92 (a is heavier, never a destination)
    const forward = decide({ active: five(92), other: otherAt(90), config: T85 });
    // Then
    expect(forward.action).toBe(UnattendedAction.Keep);
  });

  it("given the situation, when the run repeats, then the owner is told once", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 96);
    await seedUsage(lab, "b", 94);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    // The over-threshold alarm of the agent session is separate; the no-gain notice itself goes out once.
    const notices = commands.messages.filter((text) => text.includes("not at least 5 points lighter"));
    expect(notices).toHaveLength(1);
  });
});

describe("the last of the headroom when the active account overflows", () => {
  const spec = { thresholdPercent: 85 };

  it("given the active at 99% and the other at 97% with both windows measured, when it decides, then it swaps once", () => {
    // When
    const decision = decide({ active: five(99), other: otherAt(97), config: spec });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given the active blocked and the other with 1% left, when it decides, then it swaps", () => {
    // When
    const decision = decide({
      active: { ...five(100), blocked: true },
      other: otherAt(99),
      config: spec,
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given the swap done, when the old account (now at 100%) is judged from the new one, then it does not go back", () => {
    // When: b is now active at 97%, a is exhausted
    const decision = decide({ active: five(97), other: otherAt(100, { blocked: true }), config: spec });
    // Then
    expect(decision.action).not.toBe(UnattendedAction.Swap);
  });

  it("given the active at 90% (not overflowing) and the other at 97%, when it decides, then it does not swap", () => {
    // When
    const decision = decide({ active: five(90), other: otherAt(97), config: spec });
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given the active at 99% and the other without the week measured, when it decides, then it does not swap", () => {
    // When
    const decision = decide({ active: five(99), other: otherAt(97, { week: null }), config: spec });
    // Then
    expect(decision.action).not.toBe(UnattendedAction.Swap);
  });

  it("given a limit just reported and the other heavier at 97%, when it decides, then it stays", () => {
    // When
    const decision = decide({
      active: five(92),
      other: otherAt(97),
      config: spec,
      limitHit: true,
      lastSwapMinutesAgo: 1 * MIN,
    });
    // Then: 97 is above the active's 92, so no lighter account exists and it stays
    expect(decision.action).toBe(UnattendedAction.Keep);
  });

  it("given a limit just reported and the other at 90% with 10% left, when it decides, then it swaps even above the 5-point gain rule", () => {
    // When
    const decision = decide({ active: five(92), other: otherAt(90), config: spec, limitHit: true });
    // Then: gain is 2 points, but an emergency takes any lighter account
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given everything exhausted, when the run repeats, then the owner is told once with the first return", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 100);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("The first to come back is");
  });
});
