import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateWeekWindows, WeekWindowMigration, weekWindowMigratedNotice } from "../src/auto/migrations.js";
import { readAutoModes, updateAutoModes } from "../src/auto/modes-store.js";
import { systemClock } from "../src/core/types.js";
import {
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { makeSandbox } from "./registry-support.js";
import type { Lab } from "./swap-helpers.js";

const MARKER = "week-window-15";

async function savedWindows(lab: Lab, windows: Record<string, unknown>): Promise<void> {
  const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...raw, ...windows }), { mode: 0o600 });
}

const windowsOf = async (lab: Lab): Promise<unknown[]> => {
  const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  return [raw.harvestWeekHours, raw.nearResetWeekHours];
};

async function monitorLab(windows: Record<string, unknown>) {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", 20);
  await seedUsage(lab, "b", 10);
  await savedWindows(lab, windows);
  return { lab, commands };
}

const migratedEvents = async (lab: Lab) =>
  (await readEvents(lab)).filter((event) => event.type === "config.migrated");

describe("W8: the first run of the monitor moves a saved 12 to 15", () => {
  it("given both fields at 12 and no marker, when the monitor runs and then runs again, then both become 15 once, with the marker, the event and one notice", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 12, nearResetWeekHours: 12 });

    // When
    await runCca(lab, commands, [...UNATTENDED, "--json"]);
    const afterFirst = await readFile(lab.paths.autoConfigFile, "utf8");
    await runCca(lab, commands, [...UNATTENDED, "--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([15, 15]);
    expect((await readAutoModes(lab.paths)).modes.migrations).toEqual([MARKER]);
    const events = await migratedEvents(lab);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ reason: MARKER, type: "config.migrated" });
    expect(String(events[0]?.message)).toContain("12 h to 15 h");
    expect(commands.messages.filter((text) => text.includes("12 h to 15 h"))).toHaveLength(1);
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(afterFirst);
  });

  it("given only harvestWeekHours at 12, when the monitor runs, then only it changes and the event names that field", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 12, nearResetWeekHours: 20 });

    // When
    await runCca(lab, commands, [...UNATTENDED, "--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([15, 20]);
    const message = String((await migratedEvents(lab))[0]?.message);
    expect(message).toContain("harvestWeekHours");
    expect(message).not.toContain("nearResetWeekHours");
  });

  it("given one field at 10 and the other at 12, when the monitor runs, then the 10 is kept and the 12 becomes 15", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 10, nearResetWeekHours: 12 });

    // When
    await runCca(lab, commands, [...UNATTENDED, "--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([10, 15]);
  });

  it("given no field at 12, when the monitor runs, then nothing is rewritten, only the marker is added, and there is no event or notice", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 10, nearResetWeekHours: 25 });

    // When
    await runCca(lab, commands, [...UNATTENDED, "--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([10, 25]);
    expect((await readAutoModes(lab.paths)).modes.migrations).toEqual([MARKER]);
    expect(await migratedEvents(lab)).toEqual([]);
    expect(commands.messages.some((text) => text.includes("15 h"))).toBe(false);
  });

  it("given the marker is already there, when a 12 is found, then it is left alone (read as 15 by the decision)", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 12, nearResetWeekHours: 15 });
    await updateAutoModes(lab.paths, (modes) => ({ ...modes, migrations: [MARKER] }));

    // When
    await runCca(lab, commands, [...UNATTENDED, "--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([12, 15]);
    expect(await migratedEvents(lab)).toEqual([]);
  });

  it.each([
    ["auto config", ["config"]],
    ["auto config --json", ["config", "--json"]],
    ["auto simulate", ["simulate"]],
    ["auto status", ["status"]],
  ])("given a 12 saved, when %s runs (a reading command), then nothing is migrated", async (_name, args) => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 12, nearResetWeekHours: 12 });

    // When
    await runCca(lab, commands, args);

    // Then
    expect(await windowsOf(lab)).toEqual([12, 12]);
    expect((await readAutoModes(lab.paths)).found).toBe(false);
  });

  it("given a run that only decides (no --apply), when a 12 is saved, then nothing is migrated", async () => {
    // Given
    const { lab, commands } = await monitorLab({ harvestWeekHours: 12, nearResetWeekHours: 12 });

    // When
    await runCca(lab, commands, ["--json"]);

    // Then
    expect(await windowsOf(lab)).toEqual([12, 12]);
  });
});

describe("W8: without a usable auto.json nothing is done", () => {
  it("given no auto.json, when the migration runs, then it does nothing and writes no marker", async () => {
    // Given
    const sandbox = await makeSandbox();
    const sent: string[] = [];
    try {
      // When
      const result = await migrateWeekWindows({
        paths: sandbox.paths,
        clock: systemClock,
        notify: async (text) => {
          sent.push(text);
          return true;
        },
      });

      // Then
      expect(result).toBe(WeekWindowMigration.Skipped);
      expect((await readAutoModes(sandbox.paths)).found).toBe(false);
      expect(sent).toEqual([]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given an auto.json that is not valid, when the migration runs, then it is untouched and there is no marker", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      await mkdir(dirname(sandbox.paths.autoConfigFile), { recursive: true });
      await writeFile(sandbox.paths.autoConfigFile, "{ not json");

      // When
      const result = await migrateWeekWindows({
        paths: sandbox.paths,
        clock: systemClock,
        notify: async () => true,
      });

      // Then
      expect(result).toBe(WeekWindowMigration.Skipped);
      expect(await readFile(sandbox.paths.autoConfigFile, "utf8")).toBe("{ not json");
      expect((await readAutoModes(sandbox.paths)).found).toBe(false);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given an auto-modes.json from a newer cca, when the migration runs, then it leaves both files alone", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await enable(lab, new FakeCommands());
    await savedWindows(lab, { harvestWeekHours: 12 });
    const future = JSON.stringify({ version: 2 });
    await writeFile(lab.paths.autoModesFile, future);

    // When
    const result = await migrateWeekWindows({ paths: lab.paths, clock: lab.clock, notify: async () => true });

    // Then
    expect(result).toBe(WeekWindowMigration.Skipped);
    expect(await windowsOf(lab)).toEqual([12, 15]);
    expect(await readFile(lab.paths.autoModesFile, "utf8")).toBe(future);
  });

  it("given a failing notification, when the migration runs, then the files are migrated and it does not throw", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await enable(lab, new FakeCommands());
    await savedWindows(lab, { harvestWeekHours: 12, nearResetWeekHours: 12 });

    // When
    const result = await migrateWeekWindows({
      paths: lab.paths,
      clock: lab.clock,
      notify: async () => false,
    });

    // Then
    expect(result).toBe(WeekWindowMigration.Migrated);
    expect(await windowsOf(lab)).toEqual([15, 15]);
  });
});

describe("the week-window-migrated notice", () => {
  const event = (at: string, reason: string, message: string, type = "config.migrated") =>
    ({ type, reason, at, message }) as Parameters<typeof weekWindowMigratedNotice>[0][number];

  it("given no event, when the notice is derived, then there is none", () => {
    // When / Then
    expect(weekWindowMigratedNotice([])).toBeNull();
    expect(
      weekWindowMigratedNotice([event("2026-12-15T10:00:00.000Z", "other", "x", "config.change")]),
    ).toBeNull();
  });

  it("given two migration events, when the notice is derived, then it carries the latest", () => {
    // When
    const notice = weekWindowMigratedNotice([
      event("2026-12-15T10:00:00.000Z", MARKER, "old"),
      event("2026-12-16T10:00:00.000Z", MARKER, "new"),
      event("2026-12-14T10:00:00.000Z", MARKER, "older"),
    ]);

    // Then
    expect(notice).toEqual({ code: "week-window-migrated", at: "2026-12-16T10:00:00.000Z", message: "new" });
  });
});

describe("the switch reaches the monitor", () => {
  async function runWithSwitch(switchOn: boolean | null) {
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const inHours = (hours: number) => Math.round(lab.clock.now().getTime() / 1000 + hours * 3600);
    await seedUsage(lab, "a", 7, 88, inHours(3), inHours(11));
    await seedUsage(lab, "b", 20, 20, inHours(3), inHours(120));
    if (switchOn !== null)
      await updateAutoModes(lab.paths, (modes) => ({ ...modes, weekExpiryEnabled: switchOn }));
    const run = await runCca(lab, commands, [...UNATTENDED, "--json"]);
    return (JSON.parse(run.out.at(-1) ?? "{}") as { decision: Record<string, unknown> }).decision;
  }

  it("given a week at 88% resetting in 11 h, when the switch is on (the default), then the monitor spends the account (burn-expiring)", async () => {
    // When
    const result = await runWithSwitch(null);

    // Then
    expect(result).toMatchObject({ reason: "burn-expiring" });
  });

  it("given the same week, when the switch is off in auto-modes.json, then there is no burn: the monitor decides by the plain rule", async () => {
    // When
    const result = await runWithSwitch(false);

    // Then
    expect(result.reason).not.toBe("burn-expiring");
  });
});
