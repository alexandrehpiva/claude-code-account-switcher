import { describe, expect, it } from "vitest";
import { AUTO_MODE_ENV } from "../src/auto/balance-decision.js";
import { SCHEDULED_ENV_KEYS, scheduledEnv } from "../src/cli/scheduled-env.js";
import {
  activeId,
  enable,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

/** Active `a` at 45% (5 h) with calm week; `b` and `c` nearly empty: far from the 85% threshold, far apart in load. */
async function seedUnbalanced(lab: Lab): Promise<void> {
  await seedUsage(lab, "a", 45, 10);
  await seedUsage(lab, "b", 5, 10);
  await seedUsage(lab, "c", 5, 10);
}

function envOf(lab: Lab, mode?: string): Record<string, string> {
  return {
    CCA_HOME: lab.paths.home,
    CCA_USER_HOME: lab.paths.userHome,
    CCA_KEYCHAIN_BACKEND: "file",
    ...(mode === undefined ? {} : { [AUTO_MODE_ENV]: mode }),
  };
}

describe("balance mode in the unattended run", () => {
  it("given an unbalanced fleet and no mode variable, when the job runs, then the standard decision keeps the active account", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUnbalanced(lab);

    // When
    const run = await runCca(lab, commands, UNATTENDED, { env: envOf(lab) });

    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
  });

  it("given the same fleet and CCA_AUTO_MODE=balance, when the job runs, then the slot moves to a lighter account", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUnbalanced(lab);

    // When
    const run = await runCca(lab, commands, UNATTENDED, { env: envOf(lab, "balance") });

    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).not.toBe("a");
  });

  it("given an unrecognised value, when the job runs, then it falls back to the standard decision", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUnbalanced(lab);

    // When
    await runCca(lab, commands, UNATTENDED, { env: envOf(lab, "turbo") });

    // Then
    expect(await activeId(lab)).toBe("a");
  });
});

describe("the mode reaches the scheduled jobs", () => {
  it("given CCA_AUTO_MODE set at install time, when the job environment is built, then it is forwarded; unset, it is not", () => {
    // When / Then
    expect(SCHEDULED_ENV_KEYS).toContain(AUTO_MODE_ENV);
    expect(scheduledEnv({ [AUTO_MODE_ENV]: "balance" })).toEqual({ [AUTO_MODE_ENV]: "balance" });
    expect(scheduledEnv({})).toEqual({});
  });
});
