import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { registerAutoCommands } from "../src/cli/auto-commands.js";
import { AppDriver } from "./app-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

async function newLab(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  return lab;
}

async function run(
  lab: Lab,
  args: string[],
  driver: AppDriver,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const program = new Command("cca").exitOverride();
  program.command("policy").description("stand-in for the registry's policy command");
  const deps = {
    env: {
      CCA_HOME: lab.paths.home,
      CCA_USER_HOME: lab.paths.userHome,
      CCA_KEYCHAIN_BACKEND: "file",
      ...extraEnv,
    },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
  } as const;
  registerAppCommands(program, deps);
  registerAutoCommands(program, deps);
  await program.parseAsync(args, { from: "user" });
}

const readJson = async (file: string): Promise<Record<string, unknown> | null> =>
  readFile(file, "utf8")
    .then((text) => JSON.parse(text) as Record<string, unknown>)
    .catch(() => null);

const MODES_KEYS = [
  ["autoMode", "enum", "default"],
  ["notifyOnly", "boolean", false],
  ["respectManualMinutes", "integer", 0],
  ["balance.spreadPoints", "number", 25],
  ["balance.floorPercent", "number", 15],
  ["balance.weekWeight", "number", 1.5],
  ["minRunwayMinutes", "integer", 15],
] as const;

async function schemaOf(lab: Lab): Promise<Record<string, unknown>[]> {
  const driver = new AppDriver();
  await run(lab, ["settings", "schema", "--json"], driver);
  return (JSON.parse(driver.printed.join("")) as { settings: Record<string, unknown>[] }).settings;
}

describe("the schema of the modes and variants", () => {
  it.each(MODES_KEYS)(
    "given the schema, when %s is read, then it has its kind, its default, a description and no confirmation",
    async (key, kind, fallback) => {
      // Given
      const lab = await newLab();

      // When
      const entry = (await schemaOf(lab)).find((candidate) => candidate.key === key);

      // Then
      expect(entry).toMatchObject({ kind, default: fallback, confirmation: "none" });
      expect(String(entry?.description).length).toBeGreaterThan(20);
    },
  );

  it("given the schema, when the enum and the limits are read, then autoMode lists both modes and the bounds match the protocol", async () => {
    // Given
    const lab = await newLab();

    // When
    const settings = await schemaOf(lab);
    const of = (key: string) => settings.find((entry) => entry.key === key);

    // Then
    expect(of("autoMode")).toMatchObject({ values: ["default", "balance"] });
    expect(of("respectManualMinutes")).toMatchObject({ min: 0 });
    expect(of("minRunwayMinutes")).toMatchObject({ min: 0, group: "smart-swap" });
    expect(of("balance.floorPercent")).toMatchObject({ min: 0, max: 100 });
  });
});

describe("settings get and set of the modes and variants", () => {
  it.each([
    ["autoMode", "balance", "balance"],
    ["notifyOnly", "true", true],
    ["respectManualMinutes", "30", 30],
    ["balance.spreadPoints", "40", 40],
    ["balance.floorPercent", "20", 20],
    ["balance.weekWeight", "2", 2],
  ] as const)(
    "given %s, when it is set to %s, then settings get shows it and auto-modes.json holds it",
    async (key, raw, value) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();

      // When
      await run(lab, ["settings", "set", key, raw, "--json"], driver);
      const after = new AppDriver();
      await run(lab, ["settings", "get", key, "--json"], after);

      // Then
      expect(JSON.parse(driver.printed.join(""))).toMatchObject({ key, value, changed: true });
      expect(JSON.parse(after.printed.join("")).settings[0]).toMatchObject({ value, isDefault: false });
      expect(await readJson(lab.paths.autoModesFile)).not.toBeNull();
      expect(await readJson(lab.paths.autoConfigFile)).toBeNull();
    },
  );

  it("given minRunwayMinutes, when it is set to 25, then it is written in auto.json", async () => {
    // Given
    const lab = await newLab();

    // When
    await run(lab, ["settings", "set", "minRunwayMinutes", "25", "--json"], new AppDriver());

    // Then
    expect(await readJson(lab.paths.autoConfigFile)).toMatchObject({ minRunwayMinutes: 25 });
    expect(await readJson(lab.paths.autoModesFile)).toBeNull();
  });

  it.each([
    ["autoMode", "turbo"],
    ["notifyOnly", "yes"],
    ["respectManualMinutes", "-1"],
    ["respectManualMinutes", "1.5"],
    ["balance.spreadPoints", "0"],
    ["balance.weekWeight", "0"],
    ["balance.weekWeight", "-2"],
    ["balance.floorPercent", "101"],
    ["balance.floorPercent", "-1"],
    ["minRunwayMinutes", "-5"],
  ] as const)(
    "given %s = %s, when it is set, then it is refused and nothing is written",
    async (key, raw) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();

      // When
      await run(lab, ["settings", "set", key, raw, "--json"], driver);

      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(await readJson(lab.paths.autoModesFile)).toBeNull();
      expect(await readJson(lab.paths.autoConfigFile)).toBeNull();
    },
  );

  it("given the app mode, when notifyOnly is turned on and off, then neither asks for a confirmation", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(() => null);

    // When
    await run(lab, ["settings", "set", "notifyOnly", "true", "--events", "jsonl"], driver);
    await run(lab, ["settings", "set", "notifyOnly", "false", "--events", "jsonl"], driver);

    // Then
    expect(driver.lines.some((line) => line.event === "confirm-required")).toBe(false);
    expect(await readJson(lab.paths.autoModesFile)).toMatchObject({ notifyOnly: false });
  });

  it("given CCA_AUTO_MODE=balance and the file at default, when autoMode is read, then effective says balance", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "get", "autoMode", "--json"], driver, { CCA_AUTO_MODE: "balance" });

    // Then
    expect(JSON.parse(driver.printed.join("")).settings[0]).toMatchObject({
      value: "default",
      effective: "balance",
    });
  });

  it("given the file at balance and no variable, when autoMode is read, then there is no effective field", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "autoMode", "balance", "--json"], new AppDriver());
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "get", "autoMode", "--json"], driver);

    // Then
    expect(JSON.parse(driver.printed.join("")).settings[0]).not.toHaveProperty("effective");
  });
});

describe("W11: changing the mode and the presets", () => {
  it("given the switch and the windows set, when the mode and the preset values change, then the switch and the windows are intact", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "weekExpiryEnabled", "false", "--json"], new AppDriver());
    await run(lab, ["settings", "set", "harvestWeekHours", "20", "--json"], new AppDriver());
    await run(lab, ["settings", "set", "nearResetWeekHours", "10", "--json"], new AppDriver());

    // When: the cautious preset, then back to the default values, with a mode change in between
    for (const [key, value] of [
      ["thresholdPercent", "70"],
      ["projectionHorizonMinutes", "15"],
      ["autoMode", "balance"],
      ["thresholdPercent", "85"],
      ["autoMode", "default"],
    ] as const) {
      await run(lab, ["settings", "set", key, value, "--json"], new AppDriver());
    }

    // Then
    expect(await readJson(lab.paths.autoModesFile)).toMatchObject({ weekExpiryEnabled: false });
    expect(await readJson(lab.paths.autoConfigFile)).toMatchObject({
      harvestWeekHours: 20,
      nearResetWeekHours: 10,
    });
  });
});
