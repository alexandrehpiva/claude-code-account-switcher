import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { settingsOverride } from "../src/auto/simulate-with.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { AppDriver, approve } from "./app-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

interface Programs {
  readonly lab: Lab;
  /** An executable file, by absolute path. */
  readonly script: string;
  /** A file that is not executable. */
  readonly plain: string;
  /** A folder that is on the PATH and holds an executable called `notice-to-hook`. */
  readonly binDir: string;
}

async function newLab(): Promise<Programs> {
  const lab = await createLab();
  labs.push(lab);
  const binDir = join(lab.root, "bin");
  await mkdir(binDir, { recursive: true });
  const script = join(binDir, "notice-to-hook");
  await writeFile(script, "#!/bin/sh\ncat >/dev/null\n");
  await chmod(script, 0o755);
  const plain = join(binDir, "readme.txt");
  await writeFile(plain, "not a program");
  await chmod(plain, 0o644);
  return { lab, script, plain, binDir };
}

async function run(programs: Programs, args: string[], driver: AppDriver): Promise<void> {
  const { lab, binDir } = programs;
  const program = new Command("cca").exitOverride();
  program.command("policy").description("stand-in for the registry's policy command");
  registerAppCommands(program, {
    env: {
      CCA_HOME: lab.paths.home,
      CCA_USER_HOME: lab.paths.userHome,
      CCA_KEYCHAIN_BACKEND: "file",
      PATH: binDir,
    },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
  });
  await program.parseAsync(args, { from: "user" });
}

const readAuto = async (lab: Lab): Promise<{ notify?: Record<string, unknown> } | null> =>
  readFile(lab.paths.autoConfigFile, "utf8")
    .then((text) => JSON.parse(text) as { notify?: Record<string, unknown> })
    .catch(() => null);

const setCommand = (
  programs: Programs,
  value: string,
  driver: AppDriver,
  mode: "--json" | "--events" = "--events",
) =>
  run(
    programs,
    ["settings", "set", "notify.command", value, ...(mode === "--json" ? ["--json"] : ["--events", "jsonl"])],
    driver,
  );

describe("notify.command in the schema and in get", () => {
  it("given the schema, when listed, then notify.command is a command setting, confirmed unless cleared, described in product words", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver();
    // When
    await run(programs, ["settings", "schema", "--json"], driver);
    // Then
    const entry = (
      JSON.parse(driver.printed.join("")) as { settings: Record<string, unknown>[] }
    ).settings.find((candidate) => candidate.key === "notify.command");
    expect(entry).toMatchObject({
      key: "notify.command",
      group: "notifications",
      kind: "command",
      default: null,
      confirmation: { requiredUnless: [null] },
    });
    const description = String(entry?.description);
    expect(description).toContain("WhatsApp");
    expect(description).toContain("system notification");
    expect(description).not.toMatch(/\bwa\b|notify\.|auto\.json/);
  });

  it("given no auto.json, when reading notify.command, then the value is null and it is the default", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver();
    // When
    await run(programs, ["settings", "get", "notify.command", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      settings: [{ key: "notify.command", kind: "command", value: null, default: null, isDefault: true }],
    });
  });

  it("given an old auto.json with only a notify.command, when read, then it is valid and shown, and the text output does not print the arguments", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver();
    await run(programs, ["settings", "set", "thresholdPercent", "70", "--json"], new AppDriver());
    const file = programs.lab.paths.autoConfigFile;
    const saved = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
    await writeFile(
      file,
      JSON.stringify({ ...saved, notify: { command: [programs.script, "--token=SECRET-VALUE"] } }),
    );
    // When
    await run(programs, ["settings", "get", "notify.command", "--json"], driver);
    const plain = new AppDriver();
    await run(programs, ["settings", "get", "notify.command"], plain);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      settings: [{ value: [programs.script, "--token=SECRET-VALUE"], isDefault: false }],
    });
    expect(plain.printed).toEqual(["notify.command=a program with 2 items"]);
  });
});

describe("notify.command validation", () => {
  const invalid: readonly [string, (programs: Programs) => string][] = [
    ["text that is not JSON", () => "not json"],
    ["a JSON value that is not a list", () => '"/bin/true"'],
    ["a list with an empty item", (p) => JSON.stringify([p.script, ""])],
    ["a list with an item that is not a text", (p) => JSON.stringify([p.script, 5])],
    ["a relative path", () => JSON.stringify(["bin/notice-to-hook"])],
    ["a dot path", () => JSON.stringify(["./notice-to-hook"])],
    ["an absolute path that does not exist", (p) => JSON.stringify([join(p.binDir, "missing")])],
    ["a bare name that is not on the PATH", () => JSON.stringify(["no-such-program-here"])],
    ["a folder instead of a program", (p) => JSON.stringify([p.binDir])],
    ["a file that is not executable", (p) => JSON.stringify([p.plain])],
    ["a line break in an argument", (p) => JSON.stringify([p.script, "a\nb"])],
    ["a NUL character in an argument", (p) => JSON.stringify([p.script, "a\u0000b"])],
    ["a character that cannot be shown", (p) => JSON.stringify([p.script, "a\u200bb"])],
    ["17 items", (p) => JSON.stringify([p.script, ...Array.from({ length: 16 }, (_, index) => `a${index}`)])],
    ["an item of 501 characters", (p) => JSON.stringify([p.script, "x".repeat(501)])],
    [
      "items so long that the owner could not read them all in the confirmation",
      (p) => JSON.stringify([p.script, ...Array.from({ length: 6 }, () => "y".repeat(400))]),
    ],
  ];

  it.each(invalid)(
    "given %s, when set in the app mode, then it is invalid-value, nobody is asked and nothing is written",
    async (_name, value) => {
      // Given
      const programs = await newLab();
      const driver = new AppDriver(approve);
      // When
      await setCommand(programs, value(programs), driver);
      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(driver.events()).not.toContain("confirm-required");
      expect(await readAuto(programs.lab)).toBeNull();
    },
  );

  it("given an argument with a token, when the value is refused, then the message does not repeat what was typed", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify(["bin/x", "--token=SECRET-VALUE"]), driver);
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
    expect(driver.all()).not.toContain("SECRET-VALUE");
  });

  it("given an absolute executable, when set and approved, then it is saved", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver);
    // Then
    expect(driver.result()).toMatchObject({
      key: "notify.command",
      value: [programs.script],
      previous: null,
      changed: true,
    });
    expect((await readAuto(programs.lab))?.notify).toEqual({ command: [programs.script] });
  });

  it("given a bare name found on the PATH, when set and approved, then it is saved as typed", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify(["notice-to-hook", "--flag"]), driver);
    // Then
    expect(driver.result()).toMatchObject({ value: ["notice-to-hook", "--flag"], changed: true });
    expect((await readAuto(programs.lab))?.notify).toEqual({ command: ["notice-to-hook", "--flag"] });
  });

  it("given 16 items, the most allowed, when set and approved, then they are accepted", async () => {
    // Given
    const programs = await newLab();
    const sixteen = [programs.script, ...Array.from({ length: 15 }, (_, index) => `a${index}`)];
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify(sixteen), driver);
    // Then
    expect(driver.result()).toMatchObject({ changed: true });
  });
});

describe("notify.command needs the owner's button", () => {
  it("given a terminal (no app mode), when set, then it is refused as not-confirmed and nothing is written", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver, "--json");
    // Then
    expect(driver.error()).toMatchObject({
      code: "not-confirmed",
      detail: { reason: "confirmation-required" },
    });
    expect(driver.error()?.message).toContain("auto.json");
    expect(await readAuto(programs.lab)).toBeNull();
  });

  it("given the app mode, when set, then the owner is asked with notify-command and a summary with the exact program and arguments", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(
      programs,
      JSON.stringify([programs.script, "--url", "https://example.invalid/hook"]),
      driver,
    );
    // Then
    const question = driver.lines.find((line) => line.event === "confirm-required");
    expect(question?.action).toBe("notify-command");
    const summary = String(question?.summary);
    expect(summary).toContain(`Program: ${JSON.stringify(programs.script)}.`);
    expect(summary).toContain('Arguments: "--url" "https://example.invalid/hook".');
    expect(summary).toContain("will run by itself whenever a notice is sent");
    expect(summary).toContain("standard input");
  });

  it("given a program without arguments, when the owner is asked, then the summary says there are none", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver);
    // Then
    expect(String(driver.lines.find((line) => line.event === "confirm-required")?.summary)).toContain(
      "Arguments: none.",
    );
  });

  it("given a channel that is not automatic, when the owner is asked, then the summary says the program is saved but not used yet", async () => {
    // Given
    const programs = await newLab();
    await run(programs, ["settings", "set", "notify.channel", "whatsapp", "--json"], new AppDriver());
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver);
    // Then
    expect(String(driver.lines.find((line) => line.event === "confirm-required")?.summary)).toContain(
      "not automatic",
    );
    expect((await readAuto(programs.lab))?.notify).toEqual({
      channel: "whatsapp",
      command: [programs.script],
    });
  });

  it("given the owner denying, when set, then nothing is written", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver((question) =>
      JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "deny" }),
    );
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(await readAuto(programs.lab)).toBeNull();
  });

  it("given a confirmed change, when the audit is read, then it says how many items and never what they were", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script, "--token=SECRET-VALUE"]), driver);
    // Then
    const events = await readFile(programs.lab.paths.eventsFile, "utf8");
    expect(events).toContain("notify.command set (2 items)");
    expect(events).not.toContain("SECRET-VALUE");
  });
});

describe("clearing notify.command", () => {
  const savedWith = async (programs: Programs): Promise<void> => {
    await setCommand(programs, JSON.stringify([programs.script]), new AppDriver(approve));
  };

  it.each(["null", "[]"])(
    "given a saved command, when cleared with %s and no app mode, then no confirmation is asked and the other notify fields stay",
    async (value) => {
      // Given
      const programs = await newLab();
      await run(
        programs,
        ["settings", "set", "notify.dialogTimeoutSeconds", "30", "--json"],
        new AppDriver(),
      );
      await savedWith(programs);
      const driver = new AppDriver(approve);
      // When
      await setCommand(programs, value, driver, "--json");
      // Then
      expect(JSON.parse(driver.printed.join(""))).toMatchObject({
        value: null,
        previous: [programs.script],
        changed: true,
      });
      expect(driver.events()).not.toContain("confirm-required");
      const notify = (await readAuto(programs.lab))?.notify;
      expect(notify).toEqual({ dialogTimeoutSeconds: 30 });
      expect(notify).not.toHaveProperty("command");
    },
  );

  it("given a saved command, when cleared in the app mode, then it is not asked either", async () => {
    // Given
    const programs = await newLab();
    await savedWith(programs);
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, "null", driver);
    // Then
    expect(driver.events()).not.toContain("confirm-required");
    expect(driver.result()).toMatchObject({ value: null, changed: true });
  });

  it("given no command, when cleared, then nothing changes", async () => {
    // Given
    const programs = await newLab();
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, "null", driver, "--json");
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      value: null,
      previous: null,
      changed: false,
    });
    expect(await readAuto(programs.lab)).toBeNull();
  });

  it("given the same command again, when set, then it is reported as unchanged", async () => {
    // Given
    const programs = await newLab();
    await savedWith(programs);
    const driver = new AppDriver(approve);
    // When
    await setCommand(programs, JSON.stringify([programs.script]), driver);
    // Then
    expect(driver.result()).toMatchObject({ changed: false });
  });
});

describe("notify.command and the simulation", () => {
  it("given --with notify.command, when the override is built, then it is refused: a simulation sends nothing", () => {
    // Given / When / Then
    expect(() => settingsOverride(['notify.command=["/bin/true","--token=SECRET-VALUE"]'])).toThrowError(
      expect.objectContaining({
        code: "invalid-input",
        message: expect.not.stringContaining("SECRET-VALUE"),
      }),
    );
  });
});
