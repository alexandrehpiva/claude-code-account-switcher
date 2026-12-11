import { describe, expect, it } from "vitest";
import { autoConfigSchema } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { gapLimitSeconds } from "../src/auto/heartbeat.js";
import {
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const SCHEDULED = [...UNATTENDED, "--scheduled"];

async function ready() {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", 20);
  await seedUsage(lab, "b", 10);
  return { lab, commands };
}

const stateOf = (lab: Lab) => new AutoStateStore(lab.paths.autoStateFile).load();

describe("heartbeat of the scheduled monitor", () => {
  it("given the next check is 4 min ahead, when a scheduled tick exits early, then it still stamps lastTickAt and measures nothing", async () => {
    // Given
    const { lab, commands } = await ready();
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({
      ...(await store.load()),
      nextCheckAt: new Date(lab.clock.now().getTime() + 4 * MINUTE).toISOString(),
    });
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    const state = await stateOf(lab);
    expect(state.lastTickAt).toBe(lab.clock.now().toISOString());
    expect(state.lastMeasuredAt).toBeNull();
  });

  it("given the limit is the larger of 10 min and 3 x checkMaxSeconds, when it is derived, then 100 s gives 10 min, 300 s gives 15 min and 600 s gives 30 min", () => {
    const config = (checkMaxSeconds: number) =>
      autoConfigSchema.parse({
        version: 1,
        enabled: true,
        unattended: true,
        authorizedBy: null,
        authorizedAt: null,
        checkMaxSeconds,
      });
    expect(gapLimitSeconds(config(100))).toBe(600);
    expect(gapLimitSeconds(config(300))).toBe(900);
    expect(gapLimitSeconds(config(600))).toBe(1800);
  });

  it("given 18 min without a tick, when the next scheduled tick runs, then it records an auto.gap event and a log line", async () => {
    // Given
    const { lab, commands } = await ready();
    await runCca(lab, commands, SCHEDULED);
    const previous = lab.clock.now().toISOString();
    lab.clock.advance(18 * MINUTE);
    // When
    const run = await runCca(lab, commands, SCHEDULED);
    // Then
    const gap = (await readEvents(lab)).find((event) => event.type === "auto.gap");
    expect(gap).toMatchObject({
      action: "gap",
      reason: "tick-gap",
      gapSeconds: 18 * 60,
      previousTickAt: previous,
    });
    expect(run.out.join("\n")).toContain("gap: the monitor did not tick for 18 min");
  });

  it("given 18 min without a tick, when the next scheduled tick runs, then it raises an alarm once about the silence", async () => {
    // Given
    const { lab, commands } = await ready();
    await runCca(lab, commands, SCHEDULED);
    lab.clock.advance(18 * MINUTE);
    // When
    await runCca(lab, commands, SCHEDULED);
    await runCca(lab, commands, SCHEDULED);
    // Then
    const alarms = commands.messages.filter((text) => text.startsWith("ALARM cca: gap:"));
    expect(alarms).toHaveLength(1);
  });

  it("given 4 min between two ticks, when the second runs, then no gap is recorded", async () => {
    // Given
    const { lab, commands } = await ready();
    await runCca(lab, commands, SCHEDULED);
    lab.clock.advance(4 * MINUTE);
    // When
    const run = await runCca(lab, commands, SCHEDULED);
    // Then
    expect((await readEvents(lab)).some((event) => event.type === "auto.gap")).toBe(false);
    expect(run.out.join("\n")).not.toContain("gap:");
  });
});

describe("cca auto status", () => {
  it("given a tick 45 s ago, when status runs, then it shows the age and no warning", async () => {
    // Given
    const { lab, commands } = await ready();
    await runCca(lab, commands, SCHEDULED);
    lab.clock.advance(45 * SECOND);
    // When
    const run = await runCca(lab, commands, ["status"]);
    // Then
    const text = run.out.join("\n");
    expect(text).toContain("Last tick: 45 s ago.");
    expect(text).not.toContain("WARNING");
  });

  it("given the last tick 25 min ago, when status runs, then it warns that the monitor is silent", async () => {
    // Given
    const { lab, commands } = await ready();
    await runCca(lab, commands, SCHEDULED);
    lab.clock.advance(25 * MINUTE);
    // When
    const run = await runCca(lab, commands, ["status", "--json"]);
    // Then
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({
      sinceTickSeconds: 1500,
      silent: true,
      silentLimitSeconds: 900,
    });
    const text = (await runCca(lab, commands, ["status"])).out.join("\n");
    expect(text).toContain("WARNING: the monitor has been silent for 25 min");
  });

  it("given no tick recorded, when status runs, then it says so", async () => {
    const { lab, commands } = await ready();
    const run = await runCca(lab, commands, ["status"]);
    expect(run.out.join("\n")).toContain("Last tick: none recorded yet");
  });
});
