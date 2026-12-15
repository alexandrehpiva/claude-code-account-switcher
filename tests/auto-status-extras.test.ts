import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { priorityStatus } from "../src/auto/priority-status.js";
import { PriorityPhase, PriorityStore } from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import { FakeCommands, runCca, setup } from "./auto-unattended-support.js";

const decisionLine = (over: Record<string, unknown>): string =>
  JSON.stringify({
    version: 1,
    at: "2026-12-15T14:00:00.000Z",
    type: "auto.decision",
    action: "keep",
    reason: "burn-expiring",
    from: "work-a",
    to: null,
    folder: "",
    thresholdPercent: 85,
    fiveHourPercent: null,
    blocked: false,
    applied: false,
    message: "Staying on work-a.",
    ...over,
  });

async function status(lab: Awaited<ReturnType<typeof setup>>, env: Record<string, string> = {}) {
  const run = await runCca(lab, new FakeCommands(), ["status", "--json"], {
    env: {
      CCA_HOME: lab.paths.home,
      CCA_USER_HOME: lab.paths.userHome,
      CCA_KEYCHAIN_BACKEND: "file",
      ...env,
    },
  });
  return { run, json: JSON.parse(run.out.join("\n")) };
}

describe("cca auto status, explain fields", () => {
  it("given no auto.json and no events, when status runs, then the old fields keep their answer and the new ones carry defaults plus the notice that automatic swap is on by default", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { run, json } = await status(lab);
    // Then
    expect(run.exitCode).toBe(0);
    expect(json).toEqual({
      version: 1,
      lastTickAt: null,
      sinceTickSeconds: null,
      silentLimitSeconds: expect.any(Number),
      silent: false,
      nextCheckAt: null,
      lastMeasuredAt: null,
      mode: "default",
      lastDecision: null,
      weekExpiry: { enabled: true, harvestWeekHours: 15, nearResetWeekHours: 15 },
      priority: null,
      notices: [
        {
          code: "auto-default-on",
          at: expect.any(String),
          message: expect.stringContaining("Automatic swap is on by default"),
        },
      ],
    });
  });

  it.each([
    ["enable", "enable"],
    ["disable", "disable"],
  ])(
    "given auto %s wrote auto.json, when status runs, then the auto-default-on notice is gone",
    async (_name, command) => {
      // Given
      const lab = await setup([{ id: "a", cls: "work" }]);
      await runCca(lab, new FakeCommands(), [command]);
      // When
      const { json } = await status(lab);
      // Then
      expect(json.notices).toEqual([]);
    },
  );

  it("given no auto.json, when config --json runs, then the notice is there and the default is on, authorized by default", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), ["config", "--json"]);
    // Then
    const json = JSON.parse(run.out.join("\n"));
    expect(json).toMatchObject({ enabled: true, unattended: true, authorizedBy: "default" });
    expect(json.notices.map((notice: { code: string }) => notice.code)).toEqual(["auto-default-on"]);
  });

  it("given no auto.json, when status and config run in text, then the warning line is there and the file is still absent", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const status = await runCca(lab, new FakeCommands(), ["status"]);
    const config = await runCca(lab, new FakeCommands(), ["config"]);
    // Then
    expect(status.out.join("\n")).toContain("Auto-swap: on.");
    expect(status.out.join("\n")).toContain("Warning: Automatic swap is on by default");
    expect(config.out.join("\n")).toContain("On: yes");
    expect(config.out.join("\n")).toContain(
      "Authorized by: default (automatic swap is on by default; turn it off with cca auto disable)",
    );
    expect(config.out.join("\n")).toContain("Warning: Automatic swap is on by default");
    expect(existsSync(lab.paths.autoConfigFile)).toBe(false);
  });

  it("given decision events, when status runs, then lastDecision is the newest one without the fields the contract leaves out", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(
      lab.paths.eventsFile,
      `${[
        decisionLine({ at: "2026-12-15T13:00:00.000Z", reason: "active-within-limit" }),
        decisionLine({
          at: "2026-12-15T14:00:00.000Z",
          rejected: [{ accountId: "work-d", reason: "low-slack" }],
          unattended: true,
          applied: false,
        }),
      ].join("\n")}\n`,
    );
    // When
    const { json } = await status(lab);
    // Then
    expect(json.lastDecision).toEqual({
      at: "2026-12-15T14:00:00.000Z",
      action: "keep",
      reason: "burn-expiring",
      from: "work-a",
      to: null,
      message: "Staying on work-a.",
      rejected: [{ accountId: "work-d", reason: "low-slack" }],
    });
  });

  it("given CCA_AUTO_MODE=balance in the environment, when status runs, then mode is balance", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { json } = await status(lab, { CCA_AUTO_MODE: "balance" });
    // Then
    expect(json.mode).toBe("balance");
  });

  it("given CCA_AUTO_MODE with another value, when status runs, then mode is default", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { json } = await status(lab, { CCA_AUTO_MODE: "standard" });
    // Then
    expect(json.mode).toBe("default");
  });

  it("given windows set in auto.json, when status runs, then weekExpiry shows the raw values", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await runCca(lab, new FakeCommands(), ["enable", "--authorized-by", "test"]);
    const file = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
    await writeFile(
      lab.paths.autoConfigFile,
      JSON.stringify({ ...file, harvestWeekHours: 20, nearResetWeekHours: 10 }),
    );
    // When
    const { json } = await status(lab);
    // Then
    expect(json.weekExpiry).toEqual({ enabled: true, harvestWeekHours: 20, nearResetWeekHours: 10 });
  });

  it("given the switch off in auto-modes.json, when status runs, then weekExpiry is disabled with the windows kept", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, weekExpiryEnabled: false }));
    // When
    const { json } = await status(lab);
    // Then
    expect(json.weekExpiry).toEqual({ enabled: false, harvestWeekHours: 15, nearResetWeekHours: 15 });
  });

  it("given a saved window that is not allowed, when status runs, then it shows 15 h and the week-window-invalid notice", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await runCca(lab, new FakeCommands(), ["enable", "--authorized-by", "test"]);
    const file = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
    await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...file, harvestWeekHours: 13 }));
    // When
    const { json } = await status(lab);
    // Then
    expect(json.weekExpiry).toEqual({ enabled: true, harvestWeekHours: 15, nearResetWeekHours: 15 });
    expect(json.notices).toHaveLength(1);
    expect(json.notices[0]).toMatchObject({ code: "week-window-invalid", field: "harvestWeekHours" });
  });

  it("given a harvestWeekHours of 0 in auto.json, when status runs, then the switch reads as off", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await runCca(lab, new FakeCommands(), ["enable", "--authorized-by", "test"]);
    const file = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
    await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...file, harvestWeekHours: 0 }));
    // When
    const { json } = await status(lab);
    // Then
    expect(json.weekExpiry.enabled).toBe(false);
  });

  it("given a config.migrated event of the week windows, when status runs, then the week-window-migrated notice carries its time and text", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await runCca(lab, new FakeCommands(), ["enable"]);
    await writeFile(
      lab.paths.eventsFile,
      `${[
        JSON.stringify({
          type: "config.migrated",
          at: "2026-12-14T10:00:00.000Z",
          reason: "week-window-15",
          message: "older",
        }),
        JSON.stringify({
          type: "config.migrated",
          at: "2026-12-15T10:00:00.000Z",
          reason: "week-window-15",
          message: "The week windows changed.",
        }),
        JSON.stringify({
          type: "config.migrated",
          at: "2026-12-16T10:00:00.000Z",
          reason: "another-change",
          message: "other",
        }),
      ].join("\n")}\n`,
    );
    // When
    const { json } = await status(lab);
    // Then
    expect(json.notices).toEqual([
      { code: "week-window-migrated", at: "2026-12-15T10:00:00.000Z", message: "The week windows changed." },
    ]);
  });

  it("given a priority running, when status runs, then mode is priority and priority is the payload of priority status", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const now = lab.clock.now();
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      {
        accountId: "b",
        startedAt: now.toISOString(),
        until: new Date(now.getTime() + 2 * 3_600_000).toISOString(),
        stopAtPercent: 100,
        phase: PriorityPhase.Holding,
        phaseSince: now.toISOString(),
        waiting: null,
        relayingTo: null,
        returnAt: null,
        origin: Origin.App,
      },
      now,
    );
    // When
    const { json } = await status(lab);
    const alone = await priorityStatus({ paths: lab.paths, clock: lab.clock });
    // Then
    expect(json.mode).toBe("priority");
    expect(json.priority).toEqual(JSON.parse(JSON.stringify(alone)));
    expect(json.priority).toMatchObject({
      active: true,
      priority: { accountId: "b", remainingSeconds: 7200 },
    });
  });

  it("given CCA_AUTO_MODE=balance and no priority, when status runs, then mode is balance and priority is null", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { json } = await status(lab, { CCA_AUTO_MODE: "balance" });
    // Then
    expect(json.mode).toBe("balance");
    expect(json.priority).toBeNull();
  });

  const priorityOn = async (lab: Awaited<ReturnType<typeof setup>>) => {
    const now = lab.clock.now();
    await new PriorityStore(lab.paths.priorityFile, lab.paths.priorityLastEndFile).start(
      {
        accountId: "b",
        startedAt: now.toISOString(),
        until: new Date(now.getTime() + 2 * 3_600_000).toISOString(),
        stopAtPercent: 100,
        phase: PriorityPhase.Holding,
        phaseSince: now.toISOString(),
        waiting: null,
        relayingTo: null,
        returnAt: null,
        origin: Origin.App,
      },
      now,
    );
  };

  it("given a priority past its deadline that no run has ended, when status runs, then it reports expired, the mode is the normal one and the file is untouched", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await priorityOn(lab);
    const before = await readFile(lab.paths.priorityFile, "utf8");
    lab.clock.advance(2 * 3_600_000 + 1_000);

    // When
    const { json } = await status(lab);
    const alone = await priorityStatus({ paths: lab.paths, clock: lab.clock });

    // Then
    expect(alone).toMatchObject({
      active: false,
      expired: true,
      priority: { accountId: "b", remainingSeconds: 0 },
      expiringElsewhere: null,
    });
    expect(json.mode).toBe("default");
    expect(json.priority).toBeNull();
    expect(await readFile(lab.paths.priorityFile, "utf8")).toBe(before);
    expect(existsSync(lab.paths.priorityLastEndFile)).toBe(false);
  });

  it("given a priority exactly at its deadline, when status runs, then it is expired; one second before, it is active", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await priorityOn(lab);
    lab.clock.advance(2 * 3_600_000 - 1_000);

    // When
    const before = await priorityStatus({ paths: lab.paths, clock: lab.clock });
    lab.clock.advance(1_000);
    const at = await priorityStatus({ paths: lab.paths, clock: lab.clock });

    // Then
    expect(before).toMatchObject({ active: true, priority: { remainingSeconds: 1 } });
    expect(before).not.toHaveProperty("expired");
    expect(at).toMatchObject({ active: false, expired: true });
  });

  it("given a priority past its deadline and notifyOnly on, when status runs, then the mode is notify-only", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, notifyOnly: true }));
    await priorityOn(lab);
    lab.clock.advance(3 * 3_600_000);

    // When
    const { json } = await status(lab);

    // Then
    expect(json.mode).toBe("notify-only");
  });

  it("given notifyOnly on in auto-modes.json, when status runs, then mode is notify-only over the base mode", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, notifyOnly: true }));
    // When
    const plain = await status(lab);
    const balanced = await status(lab, { CCA_AUTO_MODE: "balance" });
    // Then
    expect(plain.json.mode).toBe("notify-only");
    expect(balanced.json.mode).toBe("notify-only");
  });

  it("given a priority running and notifyOnly on, when status runs, then the priority wins", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, notifyOnly: true }));
    await priorityOn(lab);
    // When
    const { json } = await status(lab);
    // Then
    expect(json.mode).toBe("priority");
  });

  it("given the mode in the file is balance, when status runs without the variable, then mode is balance", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, mode: "balance" }));
    // When
    const { json } = await status(lab);
    // Then
    expect(json.mode).toBe("balance");
  });
});
