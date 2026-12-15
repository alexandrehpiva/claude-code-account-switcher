import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario, SCENARIO_NAMES, ScenarioName } from "../src/auto/scenarios.js";
import { UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";

const NOW = new Date("2026-12-15T14:00:00.000Z");
const config = { ...defaultAutoConfig(), thresholdPercent: 85 };

function stepsOf(name: (typeof ScenarioName)[keyof typeof ScenarioName]) {
  const run = runScenario(name, config, NOW);
  return run.timeline?.steps ?? [];
}

describe("priority scenarios", () => {
  it("given the priority account at 92%, when the scenario runs, then every step holds it though the default would leave (priority-hold)", () => {
    // When
    const steps = stepsOf(ScenarioName.PriorityHold);
    // Then
    expect(steps.length).toBeGreaterThan(3);
    expect(steps.every((step) => step.decision.reason === UnattendedReason.PriorityHold)).toBe(true);
    expect(steps.every((step) => step.committed === null)).toBe(true);
  });

  it("given the priority account's 5 h window is full, when the scenario runs, then the default uses another account (priority-relay)", () => {
    // When
    const [first] = stepsOf(ScenarioName.PriorityRelay);
    // Then
    expect(first?.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitBlocked,
      from: "work-b",
    });
  });

  it("given the priority is relaying and the window reopens, when the scenario runs, then the slot goes back without the minimum interval and holds (priority-return)", () => {
    // When
    const steps = stepsOf(ScenarioName.PriorityReturn);
    // Then
    const back = steps.find((step) => step.decision.reason === UnattendedReason.PriorityReturn);
    expect(back?.decision).toMatchObject({ action: UnattendedAction.Swap, to: "work-b" });
    expect(back?.minute).toBe(6);
    const after = steps.find((step) => step.minute === 7);
    expect(after?.decision.reason).toBe(UnattendedReason.PriorityHold);
  });

  it("given the week of the priority account is spent, when the scenario runs, then the priority ends at once and the default leaves (priority-week-exhausted)", () => {
    // When
    const [first] = stepsOf(ScenarioName.PriorityWeekExhausted);
    // Then
    expect(first?.decision.reason).not.toBe(UnattendedReason.PriorityHold);
    expect(first?.decision).toMatchObject({ action: UnattendedAction.Swap, from: "work-b" });
  });

  it("given the deadline passes above the threshold, when the scenario runs, then it holds until then and the default leaves in the same evaluation (priority-expired)", () => {
    // When
    const steps = stepsOf(ScenarioName.PriorityExpired);
    // Then
    const held = steps.filter((step) => step.minute < 6);
    expect(held.every((step) => step.decision.reason === UnattendedReason.PriorityHold)).toBe(true);
    const ending = steps.find((step) => step.minute === 6);
    expect(ending?.decision).toMatchObject({
      action: UnattendedAction.Swap,
      reason: UnattendedReason.ExitThreshold,
    });
  });

  it("given the two runs of one scenario, when compared, then they are identical (the priority state is per run)", () => {
    // When
    const first = stepsOf(ScenarioName.PriorityExpired).map((step) => step.decision.reason);
    const second = stepsOf(ScenarioName.PriorityExpired).map((step) => step.decision.reason);
    // Then
    expect(second).toEqual(first);
  });

  it("given the scenario names, when listed, then the older ones are still there with the new priority ones after them", () => {
    // Then
    expect(SCENARIO_NAMES).toEqual(
      expect.arrayContaining([
        "parallel-agents",
        "burn-expiring",
        "priority-hold",
        "priority-relay",
        "priority-return",
        "priority-week-exhausted",
        "priority-expired",
      ]),
    );
  });
});
