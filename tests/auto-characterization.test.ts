// Pins the decisions of the swap rule as they are, so a change to one rule cannot silently alter another. The
// snapshot was recorded before `burnExpiring` existed; every later change runs against it with the option off.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario } from "../src/auto/scenarios.js";
import { at, DAY, decide, HOUR, MIN, NOW } from "./auto-decision-support.js";

const PINNED_SCENARIOS = [
  "parallel-agents",
  "near-ceiling",
  "blocked",
  "incident-90-to-100",
  "pro-exhausting",
  "rising-43",
  "incident-all-blocked-then-restore",
  "candidate-ignored-before-block",
  "pro-burst-after-swap",
] as const;

/** `burnExpiring` off keeps the rule exactly as it was; the field is ignored by versions that predate it. */
const LEGACY = { burnExpiring: false };

const digest = (text: string): string => createHash("sha1").update(text).digest("hex").slice(0, 8);

describe("the synthetic scenarios, unchanged", () => {
  it.each(PINNED_SCENARIOS)(
    "given %s with the defaults and the legacy rule, when it runs, then the run is the recorded one",
    (name) => {
      // When
      const run = runScenario(name, { ...defaultAutoConfig(), ...LEGACY }, new Date(NOW));

      // Then
      expect(JSON.stringify(run, null, 1)).toMatchSnapshot();
    },
  );
});

describe("the synthetic scenarios with the new default", () => {
  it.each(PINNED_SCENARIOS)(
    "given %s, when burn is on (the default), then the run equals the one with burn off (no account of it has an expiring week)",
    (name) => {
      // When
      const withBurn = runScenario(name, defaultAutoConfig(), new Date(NOW));
      const without = runScenario(name, { ...defaultAutoConfig(), ...LEGACY }, new Date(NOW));

      // Then
      expect(JSON.stringify(withBurn)).toBe(JSON.stringify(without));
    },
  );
});

describe("the decision grid, unchanged", () => {
  it("given a grid of active and other accounts, when each is decided with the legacy rule, then every decision is the recorded one", () => {
    // Given
    const lines: string[] = [];
    const others = {
      calm: { five: 5, week: 10, weekReset: at(5 * DAY) },
      harvest: { five: 0, week: 90, weekReset: at(6 * HOUR) },
      heavier: { five: 97, week: 10, weekReset: at(5 * DAY) },
      blocked: { five: 100, week: 10, weekReset: at(5 * DAY), blocked: true },
    };

    // When
    for (const five of [10, 86, 97, 100]) {
      for (const week of [10, 88, 96]) {
        for (const weekReset of [3 * HOUR, 3 * DAY]) {
          for (const fiveReset of [20 * MIN, 3 * HOUR]) {
            for (const [otherName, other] of Object.entries(others)) {
              for (const lastSwapMinutesAgo of [undefined, 5]) {
                const decision = decide({
                  active: {
                    five,
                    fiveReset: at(fiveReset),
                    week,
                    weekReset: at(weekReset),
                    ...(five === 100 ? { blocked: true } : {}),
                  },
                  other,
                  config: { thresholdPercent: 85, ...LEGACY },
                  ...(lastSwapMinutesAgo === undefined ? {} : { lastSwapMinutesAgo }),
                });
                const key = `5h ${five}/${fiveReset / MIN}m wk ${week}/${weekReset / HOUR}h other ${otherName} swap ${lastSwapMinutesAgo ?? "-"}`;
                lines.push(
                  `${key} => ${decision.action} ${decision.reason} ${decision.to ?? "-"} ${digest(decision.message)}`,
                );
              }
            }
          }
        }
      }
    }

    // Then
    expect(lines.join("\n")).toMatchSnapshot();
  });
});
