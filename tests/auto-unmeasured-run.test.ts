import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";

const SESSION = "00000000-0000-4000-8000-000000000001";

async function setSessionAlarm(path: string): Promise<void> {
  const config = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify({ ...config, alarmSessionId: SESSION }));
}

describe("run: the active account cannot be measured", () => {
  it("given three runs in a row without a reading of the active account and a measured account with headroom, when they run, then the third swaps to it", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "b", 5, 5);

    // When
    const first = await runCca(lab, commands, UNATTENDED);
    const second = await runCca(lab, commands, UNATTENDED);
    const staying = await activeId(lab);
    const third = await runCca(lab, commands, UNATTENDED);

    // Then
    expect([first.exitCode, second.exitCode, third.exitCode]).toEqual([0, 0, 0]);
    expect(staying).toBe("a");
    expect(await activeId(lab)).toBe("b");
    const decisions = (await readEvents(lab)).filter((event) => event.type === "auto.decision");
    expect(decisions.at(-1)).toMatchObject({ reason: "exit-unmeasured" });
  });

  it("given three runs in a row without any reading and nowhere to go, when they run, then it does not swap and raises the alarm once on the session", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await setSessionAlarm(lab.paths.autoConfigFile);

    // When
    for (let index = 0; index < 5; index += 1) await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    const alarms = commands.calls.filter(
      (call) => call.command === WA_PATH && call.args.includes("question"),
    );
    expect(alarms).toHaveLength(1);
    expect(alarms[0]?.args).toEqual(["notify", "--kind", "question", "--session", SESSION, "--text", "-"]);
    expect(alarms[0]?.input).toContain("could not be measured in 3 runs in a row");
  });

  it("given the alarm cannot reach the session, when it is raised, then a plain report goes to the owner instead", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    commands.failWa = true;
    await enable(lab, commands);

    // When
    for (let index = 0; index < 3; index += 1) await runCca(lab, commands, UNATTENDED);

    // Then: every attempt failed, so nothing is remembered as sent and the next run tries again.
    const attempts = commands.calls.filter((call) => call.command === WA_PATH && call.args[0] === "notify");
    expect(attempts.some((call) => call.args.includes("final_report"))).toBe(true);
  });
});
