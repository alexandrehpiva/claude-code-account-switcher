// R1: the decisions of the ten synthetic scenarios, recorded before the week-expiry switch and the 5-hour steps
// existed, with both week windows fixed at 10 h so the record does not depend on the default window. A change that
// alters any field of any decision fails here.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { runScenario, SCENARIO_NAMES } from "../src/auto/scenarios.js";
import { NOW } from "./auto-decision-support.js";

const GOLDEN = JSON.parse(
  readFileSync(new URL("./golden/auto-scenarios-r1.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const config = { ...defaultAutoConfig(), harvestWeekHours: 10, nearResetWeekHours: 10 };

describe("R1: the pure decision of the synthetic scenarios is unchanged", () => {
  it("given the recorded set, when the scenarios are listed, then all ten are recorded", () => {
    expect(SCENARIO_NAMES).toHaveLength(10);
    expect(Object.keys(GOLDEN).sort()).toEqual([...SCENARIO_NAMES].sort());
  });

  it.each(SCENARIO_NAMES)(
    "given %s with both week windows at 10 h, when it runs, then every field equals the recorded run",
    (name) => {
      // When
      const run = JSON.parse(JSON.stringify(runScenario(name, config, new Date(NOW))));

      // Then
      expect(run).toEqual(GOLDEN[name]);
    },
  );
});
