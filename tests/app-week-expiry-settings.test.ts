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

async function run(lab: Lab, args: string[], driver: AppDriver): Promise<void> {
  const program = new Command("cca").exitOverride();
  program.command("policy").description("stand-in for the registry's policy command");
  const deps = {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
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

const FIELDS = ["harvestWeekHours", "nearResetWeekHours"] as const;

const readJson = async (file: string): Promise<Record<string, unknown> | null> =>
  readFile(file, "utf8")
    .then((text) => JSON.parse(text) as Record<string, unknown>)
    .catch(() => null);

describe("the schema of the week windows and the switch", () => {
  it("given the schema, when it is read, then both windows carry min 5, max null, step 5 and default 15, and the switch is a boolean on by default", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "schema", "--json"], driver);

    // Then
    const { settings } = JSON.parse(driver.printed.join("")) as { settings: Record<string, unknown>[] };
    for (const key of FIELDS) {
      expect(settings.find((entry) => entry.key === key)).toMatchObject({
        kind: "integer",
        min: 5,
        max: null,
        step: 5,
        default: 15,
        confirmation: "none",
      });
    }
    expect(settings.find((entry) => entry.key === "weekExpiryEnabled")).toMatchObject({
      kind: "boolean",
      default: true,
      confirmation: "none",
    });
    expect(settings.find((entry) => entry.key === "thresholdPercent")).not.toHaveProperty("step");
  });
});

describe("W1: valid windows are accepted and written", () => {
  it.each(FIELDS.flatMap((key) => [5, 10, 15, 100].map((hours) => [key, hours] as const)))(
    "given the switch on, when %s is set to %s, then it is accepted and settings get shows it",
    async (key, hours) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();

      // When
      await run(lab, ["settings", "set", key, String(hours), "--json"], driver);
      const after = new AppDriver();
      await run(lab, ["settings", "get", key, "--json"], after);

      // Then
      expect(JSON.parse(driver.printed.join(""))).toMatchObject({ key, value: hours });
      expect(JSON.parse(after.printed.join("")).settings[0]).toMatchObject({ value: hours });
      // 15 is the default: it is accepted and kept as it is, without writing a file for nothing.
      if (hours !== 15) expect((await readJson(lab.paths.autoConfigFile))?.[key]).toBe(hours);
    },
  );

  it("given 100 h in both fields, when they are set one after the other, then both are written (there is no maximum)", async () => {
    // Given
    const lab = await newLab();

    // When
    await run(lab, ["settings", "set", "harvestWeekHours", "100", "--json"], new AppDriver());
    await run(lab, ["settings", "set", "nearResetWeekHours", "100", "--json"], new AppDriver());

    // Then
    expect(await readJson(lab.paths.autoConfigFile)).toMatchObject({
      harvestWeekHours: 100,
      nearResetWeekHours: 100,
    });
  });
});

describe("W2 and W3: windows that are refused", () => {
  const savedFile = async (lab: Lab): Promise<string> => {
    await run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], new AppDriver());
    return readFile(lab.paths.autoConfigFile, "utf8");
  };

  it.each(FIELDS)(
    "given %s = 0, when set, then it is refused, the file is intact and the message names the switch",
    async (key) => {
      // Given
      const lab = await newLab();
      const saved = await savedFile(lab);
      const driver = new AppDriver();

      // When
      await run(lab, ["settings", "set", key, "0", "--json"], driver);

      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(driver.error()?.message).toContain(
        "use a window of 5 h or more; to not use it, turn the switch off",
      );
      expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(saved);
    },
  );

  it.each(FIELDS.flatMap((key) => [7, 12, 13, 4].map((hours) => [key, hours] as const)))(
    "given %s = %s, when set, then it is refused with the rule in the message and the file is intact",
    async (key, hours) => {
      // Given
      const lab = await newLab();
      const saved = await savedFile(lab);
      const driver = new AppDriver();

      // When
      await run(lab, ["settings", "set", key, String(hours), "--json"], driver);

      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(driver.error()?.message).toContain("use multiples of 5");
      expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(saved);
    },
  );

  it("given a value below 5, when set, then the message carries the minimum", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "set", "harvestWeekHours", "3", "--json"], driver);

    // Then
    expect(driver.error()?.message).toContain("minimum of 5");
  });

  it("given auto enable with --harvest-week-h 13 and --near-reset-week-h 0, when it runs, then each is refused with the same messages and nothing is written", async () => {
    // Given
    const lab = await newLab();
    const harvest = new AppDriver();
    const near = new AppDriver();

    // When
    await run(lab, ["auto", "enable", "--harvest-week-h", "13", "--json"], harvest);
    await run(lab, ["auto", "enable", "--near-reset-week-h", "0", "--json"], near);

    // Then
    expect(harvest.error()?.message).toContain("--harvest-week-h: use multiples of 5");
    expect(near.error()?.message).toContain(
      "--near-reset-week-h: use a window of 5 h or more; to not use it, turn the switch off",
    );
    expect(await readJson(lab.paths.autoConfigFile)).toBeNull();
  });

  it("given auto enable with --harvest-week-h 20, when it runs, then it is written like settings set", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(
      lab,
      ["auto", "enable", "--harvest-week-h", "20", "--near-reset-week-h", "5", "--json"],
      driver,
    );

    // Then
    expect(await readJson(lab.paths.autoConfigFile)).toMatchObject({
      harvestWeekHours: 20,
      nearResetWeekHours: 5,
    });
  });
});

describe("weekExpiryEnabled", () => {
  it("given no file, when it is read, then it is true and the default", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "get", "weekExpiryEnabled", "--json"], driver);

    // Then
    expect(JSON.parse(driver.printed.join("")).settings[0]).toMatchObject({
      key: "weekExpiryEnabled",
      value: true,
      default: true,
      isDefault: true,
    });
  });

  it("given the switch, when it is set to false, then it is stored in auto-modes.json, auto.json is not created and get shows it", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "set", "weekExpiryEnabled", "false", "--json"], driver);
    const after = new AppDriver();
    await run(lab, ["settings", "get", "weekExpiryEnabled", "--json"], after);

    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      key: "weekExpiryEnabled",
      value: false,
      previous: true,
      changed: true,
    });
    expect(await readJson(lab.paths.autoModesFile)).toMatchObject({ version: 1, weekExpiryEnabled: false });
    expect(await readJson(lab.paths.autoConfigFile)).toBeNull();
    expect(JSON.parse(after.printed.join("")).settings[0]).toMatchObject({ value: false, isDefault: false });
  });

  it("given the app mode, when the switch is set, then no confirmation is asked and the change is audited", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "set", "weekExpiryEnabled", "false", "--events", "jsonl"], driver);

    // Then
    expect(driver.events()).not.toContain("confirm-required");
    expect(driver.result()).toMatchObject({ key: "weekExpiryEnabled", value: false, changed: true });
    expect(await readFile(lab.paths.eventsFile, "utf8")).toContain("weekExpiryEnabled=false");
  });

  it("given the switch already on, when it is set to true, then changed is false and no file is written", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "set", "weekExpiryEnabled", "true", "--json"], driver);

    // Then
    expect(JSON.parse(driver.printed.join("")).changed).toBe(false);
    expect(await readJson(lab.paths.autoModesFile)).toBeNull();
  });

  it("given a value that is not a boolean, when set, then it is refused", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "set", "weekExpiryEnabled", "maybe", "--json"], driver);

    // Then
    expect(driver.error()?.code).toBe("invalid-value");
  });

  it("given the switch off and a window saved, when the window is read, then the value stays (the switch does not erase it)", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "harvestWeekHours", "20", "--json"], new AppDriver());
    await run(lab, ["settings", "set", "weekExpiryEnabled", "false", "--json"], new AppDriver());
    const driver = new AppDriver();

    // When
    await run(lab, ["settings", "get", "harvestWeekHours", "--json"], driver);

    // Then
    expect(JSON.parse(driver.printed.join("")).settings[0]).toMatchObject({ value: 20 });
  });
});
