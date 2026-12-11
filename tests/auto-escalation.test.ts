import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { ProcessRunner } from "../src/meter/usage-source.js";
import { UsageSourceError } from "../src/meter/usage-source.js";
import {
  activeId,
  enable,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";

const SESSION = "00000000-0000-4000-8000-000000000001";

/** A `claude -p /usage` that keeps failing with a message the test can change. */
class FailingRunner implements ProcessRunner {
  message = "the claude process failed or took too long (exit code 1)";
  async run(): Promise<string> {
    throw new UsageSourceError(this.message);
  }
}

async function labWithAlarm() {
  const lab = await setup(WORK_A_B_PERSONAL_C);
  const commands = new FakeCommands();
  await enable(lab, commands);
  const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...config, alarmSessionId: SESSION }));
  return { lab, commands };
}

const questions = (commands: FakeCommands) =>
  commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("question"));
const reports = (commands: FakeCommands) =>
  commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("final_report"));

describe("escalation of a measurement that keeps failing", () => {
  it("given three failed runs, when the third ends, then ONE alarm wakes the session with the exact error and what may have changed", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    const runner = new FailingRunner();

    // When
    for (let index = 0; index < 6; index += 1) {
      await runCca(lab, commands, UNATTENDED, { meterRunner: runner });
    }

    // Then
    const alarms = questions(commands);
    expect(alarms).toHaveLength(1);
    const text = alarms[0]?.input ?? "";
    expect(text).toContain(
      "claude: the claude process failed or took too long (exit code 1)".replace(
        "claude: ",
        "usage-command: ",
      ),
    );
    expect(text).toContain("could not be measured in 3 runs in a row");
    expect(text).toContain("What may have changed");
    expect(text).toContain("src/meter/usage-parser.ts");
    expect(text).toContain("Please check and fix this urgently");
  });

  it("given only two failed runs, when they end, then nothing is sent yet", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();

    // When
    for (let index = 0; index < 2; index += 1) {
      await runCca(lab, commands, UNATTENDED, { meterRunner: new FailingRunner() });
    }

    // Then
    expect(questions(commands)).toHaveLength(0);
  });

  it("given an account measured with headroom, when the third run fails, then the alarm says the slot already moved there", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    await seedUsage(lab, "b", 5, 5);

    // When
    for (let index = 0; index < 3; index += 1) {
      await runCca(lab, commands, UNATTENDED, { meterRunner: new FailingRunner() });
    }

    // Then
    expect(await activeId(lab)).toBe("b");
    const text = questions(commands)[0]?.input ?? "";
    expect(text).toContain("I am moving the slot now to Work B");
    expect(text).toContain("most real headroom");
  });

  it("given no account eligible, when the alarm goes out, then it lists every account with its reason and the first return time", async () => {
    // Given: b is at its limit with a known reset; c has no reading at all
    const { lab, commands } = await labWithAlarm();
    await seedUsage(lab, "b", 100, 40);

    // When
    for (let index = 0; index < 3; index += 1) {
      await runCca(lab, commands, UNATTENDED, { meterRunner: new FailingRunner() });
    }

    // Then
    expect(await activeId(lab)).toBe("a");
    const text = questions(commands)[0]?.input ?? "";
    expect(text).toContain("NO account eligible to receive the slot");
    expect(text).toContain("Accounts ruled out:");
    expect(text).toContain("blocked until");
    expect(text).toContain("usage not measured");
    expect(text).toContain("The first to return is");
  });

  it("given the same error for many runs, when it changes, then the new error is told again", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    const runner = new FailingRunner();
    for (let index = 0; index < 4; index += 1)
      await runCca(lab, commands, UNATTENDED, { meterRunner: runner });
    expect(questions(commands)).toHaveLength(1);

    // When
    runner.message = "/usage answered in a format that is not recognized (12 lines, 0 with a percentage)";
    await runCca(lab, commands, UNATTENDED, { meterRunner: runner });

    // Then
    expect(questions(commands)).toHaveLength(2);
    expect(questions(commands)[1]?.input).toContain(
      "format that is not recognized (12 lines, 0 with a percentage)",
    );
  });

  it("given an alarm in force, when the measurement works again, then the owner is told once and a later failure alarms again", async () => {
    // Given
    const { lab, commands } = await labWithAlarm();
    const runner = new FailingRunner();
    for (let index = 0; index < 3; index += 1)
      await runCca(lab, commands, UNATTENDED, { meterRunner: runner });
    expect(questions(commands)).toHaveLength(1);

    // When: it works again (a header capture is available), twice
    await seedUsage(lab, "a", 10, 10);
    await runCca(lab, commands, UNATTENDED, { meterRunner: runner });
    await runCca(lab, commands, UNATTENDED, { meterRunner: runner });

    // Then
    const recoveries = reports(commands).filter((call) => call.input?.includes("is being measured again"));
    expect(recoveries).toHaveLength(1);

    // When: it breaks again (the cached reading is older than its 5 min by then)
    lab.clock.advance(10 * 60_000);
    await writeFile(`${lab.paths.home}/meter-input/a.txt`, "");
    for (let index = 0; index < 3; index += 1)
      await runCca(lab, commands, UNATTENDED, { meterRunner: runner });

    // Then
    expect(questions(commands)).toHaveLength(2);
  });
});
