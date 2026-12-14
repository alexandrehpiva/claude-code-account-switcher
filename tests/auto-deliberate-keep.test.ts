import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { isDeliberateKeep, UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import { at, decide, FAR, HOUR, MIN, OTHER_FAR } from "./auto-decision-support.js";
import {
  activeId,
  enable,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
} from "./auto-unattended-support.js";

const SESSION = "00000000-0000-4000-8000-000000000002";
const T85 = { thresholdPercent: 85 };
const secondsOf = (ms: number): number => Math.floor(ms / 1000);

describe("which keeps are a deliberate decision of the rule", () => {
  it("given the active account over the threshold with its week about to reset, when it decides, then the keep is deliberate (stay-near-reset)", () => {
    // When
    const decision = decide({
      active: { five: 10, fiveReset: at(3 * HOUR), week: 92, weekReset: at(5 * HOUR) },
      config: T85,
    });

    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(isDeliberateKeep(decision)).toBe(true);
  });

  it("given an alternative lighter by less than the minimum gain, when it decides, then the keep is deliberate (the gain rule already told the owner)", () => {
    // When
    const decision = decide({
      active: { five: 96, fiveReset: at(3 * HOUR), week: 10, weekReset: FAR },
      other: { five: 94, fiveReset: at(3 * HOUR), week: 10, weekReset: OTHER_FAR },
      config: T85,
    });

    // Then
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(isDeliberateKeep(decision)).toBe(true);
  });

  it("given the only alternative heavier than the active account, when it decides, then the keep is not deliberate (nowhere to go)", () => {
    // When
    const decision = decide({
      active: { five: 90, fiveReset: at(3 * HOUR), week: 10, weekReset: FAR },
      other: { five: 97, fiveReset: at(3 * HOUR), week: 10, weekReset: OTHER_FAR },
      config: T85,
    });

    // Then
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(isDeliberateKeep(decision)).toBe(false);
  });

  it("given the active account at the ceiling and a destination whose week was not measured, when it decides, then the keep is not deliberate", () => {
    // When
    const decision = decide({
      active: { five: 99, fiveReset: at(3 * HOUR), week: 10, weekReset: FAR },
      other: { five: 0, week: null },
      config: T85,
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(isDeliberateKeep(decision)).toBe(false);
  });

  it("given the active account that could not be measured, when it decides, then the keep is not deliberate", () => {
    // When
    const decision = decide({ active: {}, activeUnmeasured: true, unmeasuredRounds: 1 });

    // Then
    expect(isDeliberateKeep(decision)).toBe(false);
  });

  it("given a swap, when it is asked, then it is not a keep", () => {
    // When
    const decision = decide({
      active: { five: 92, fiveReset: at(3 * HOUR), week: 10, weekReset: FAR },
      config: T85,
    });

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(isDeliberateKeep(decision)).toBe(false);
  });
});

async function labWithAlarm() {
  const lab = await setup([
    { id: "a", cls: "work", label: "Work A" },
    { id: "b", cls: "work", label: "Work B" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...config, alarmSessionId: SESSION }));
  return { lab, commands };
}

const questions = (commands: FakeCommands) =>
  commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("question"));

describe("the over-threshold alarm of a run", () => {
  it("given the active account at 90% of the 5 h window that resets in 20 minutes, when it runs twice, then it stays and nobody is alarmed", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    const reset = secondsOf(lab.clock.now().getTime() + 20 * MIN);
    await seedUsage(lab, "a", 90, 10, reset);
    await seedUsage(lab, "b", 10, 10);

    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    expect(questions(commands)).toHaveLength(0);
  });

  it("given a harvest that moved the slot into an account at 90% of a week that resets in 6 hours, when the next run stays there, then nobody is alarmed", async () => {
    // Given: a is calm; b has 10% of its week left, expiring in 6 hours
    const { lab, commands } = await labWithAlarm();
    const weekReset = secondsOf(lab.clock.now().getTime() + 6 * HOUR);
    await seedUsage(lab, "a", 10, 10);
    await seedUsage(lab, "b", 0, 90, 1798588800, weekReset);

    // When
    await runCca(lab, commands, UNATTENDED);
    const afterHarvest = await activeId(lab);
    lab.clock.advance(5 * MIN);
    await seedUsage(lab, "a", 10, 10);
    await seedUsage(lab, "b", 2, 90, 1798588800, weekReset);
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(afterHarvest).toBe("b");
    expect(await activeId(lab)).toBe("b");
    expect(questions(commands)).toHaveLength(0);
  });

  it("given the active account at 90% and the only other one heavier, when it runs repeatedly, then the owner is alarmed once (the tool has nowhere to move)", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    await seedUsage(lab, "a", 90, 10);
    await seedUsage(lab, "b", 97, 10);

    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    const alarms = questions(commands);
    expect(alarms).toHaveLength(1);
    expect(alarms[0]?.input).toContain("the automatic swap did not move it");
  });

  it("given the active account at the ceiling and a destination that was not measured in the week, when it runs, then the owner is alarmed", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    await seedUsage(lab, "a", 99, 10);
    await seedUsage(lab, "b", 0, null);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    expect(questions(commands)).toHaveLength(1);
  });
});
