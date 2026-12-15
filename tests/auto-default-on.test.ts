import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { autoConfigSchema, defaultAutoConfig, isUnattendedAllowed } from "../src/auto/auto-config.js";
import { announceDefaultOn, DefaultOnNotice } from "../src/auto/migrations.js";
import { readAutoModes } from "../src/auto/modes-store.js";
import { systemClock } from "../src/core/types.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  runCommand,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { makeSandbox } from "./registry-support.js";
import type { Lab } from "./swap-helpers.js";

const MARKER = "auto-default-on";
const TWO = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
];

/** Two accounts, the active one at its limit and the other free: a swap is due whenever swapping is allowed. */
async function dueSwapLab() {
  const lab = await setup(TWO);
  const commands = new FakeCommands();
  await seedUsage(lab, "a", 99);
  await seedUsage(lab, "b", 10);
  return { lab, commands };
}

const fileExists = (lab: Lab): Promise<boolean> =>
  readFile(lab.paths.autoConfigFile, "utf8").then(
    () => true,
    () => false,
  );

const readFileOf = async (lab: Lab): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;

const defaultOnEvents = async (lab: Lab) =>
  (await readEvents(lab)).filter((event) => event.type === "config.default-on");

const told = (commands: FakeCommands): string[] =>
  commands.messages.filter((text) => text.includes("Automatic swap is on by default"));

describe("the built-in default: automatic swap is on", () => {
  it("given the default configuration, when read, then it is enabled and unattended, authorized by default", () => {
    // Given / When
    const config = defaultAutoConfig();
    // Then
    expect(config).toMatchObject({
      enabled: true,
      unattended: true,
      authorizedBy: "default",
      authorizedAt: null,
    });
    expect(isUnattendedAllowed(null)).toBe(true);
    expect(isUnattendedAllowed(config)).toBe(true);
    expect(isUnattendedAllowed({ ...config, enabled: false })).toBe(false);
    expect(isUnattendedAllowed({ ...config, unattended: false })).toBe(false);
  });
});

describe("the five populations", () => {
  it("given no auto.json, when the monitor runs, then it swaps, writes no auto.json and tells the owner once", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    const first = await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(first.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await fileExists(lab)).toBe(false);
    expect(told(commands)).toHaveLength(1);
    expect(told(commands)[0]).toContain("cca auto disable");
    expect(await defaultOnEvents(lab)).toHaveLength(1);
    expect((await readAutoModes(lab.paths)).modes.migrations).toEqual([MARKER]);
  });

  it("given an auto.json that is on, when the monitor runs, then it stays byte for byte as it was, nothing is announced and it swaps", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    await enable(lab, commands);
    const before = await readFile(lab.paths.autoConfigFile, "utf8");
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
    expect(told(commands)).toEqual([]);
    expect(await defaultOnEvents(lab)).toEqual([]);
    expect((await readAutoModes(lab.paths)).modes.migrations).not.toContain(MARKER);
  });

  it("given an auto.json the owner turned off, when the monitor runs, then it stays off and untouched and nothing swaps", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    await enable(lab, commands);
    await runCca(lab, commands, ["disable"]);
    const before = await readFile(lab.paths.autoConfigFile, "utf8");
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
    expect(told(commands)).toEqual([]);
  });

  it("given an auto.json that was never enabled (enabled false, authorizedBy null), when the monitor runs, then it stays off", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    await writeFile(
      lab.paths.autoConfigFile,
      JSON.stringify({
        version: 1,
        enabled: false,
        unattended: false,
        authorizedBy: null,
        authorizedAt: null,
      }),
      { mode: 0o600 },
    );
    const before = await readFile(lab.paths.autoConfigFile, "utf8");
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
    expect(told(commands)).toEqual([]);
  });

  it("given the file written by auto disable with no file, when compared with the one written by enable, then it has the very same fields, so an older cca reads it", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    await runCca(lab, commands, ["disable"]);
    const disabled = await readFileOf(lab);
    await runCca(lab, commands, ["enable"]);
    const enabled = await readFileOf(lab);
    // Then
    expect(Object.keys(disabled).sort()).toEqual(Object.keys(enabled).sort());
    expect(autoConfigSchema.safeParse(disabled).success).toBe(true);
    expect(autoConfigSchema.safeParse(enabled).success).toBe(true);
  });
});

describe("auto disable and enable with the default on", () => {
  it("given no auto.json, when auto disable runs, then it writes a file that is off with the default for everything else, and a later run does not swap", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    const run = await runCca(lab, commands, ["disable"]);
    const later = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("turned OFF");
    expect(await readFileOf(lab)).toEqual({
      ...defaultAutoConfig(),
      enabled: false,
      unattended: false,
      authorizedBy: null,
    });
    expect(later.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
  });

  it("given no auto.json, when auto disable --json runs, then changed is true; a second time it is false and writes nothing", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    const first = await runCca(lab, commands, ["disable", "--json"]);
    const written = await readFile(lab.paths.autoConfigFile, "utf8");
    const second = await runCca(lab, commands, ["disable", "--json"]);
    // Then
    expect(JSON.parse(first.out.join(""))).toMatchObject({ enabled: false, changed: true });
    expect(JSON.parse(second.out.join(""))).toMatchObject({ enabled: false, changed: false });
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(written);
  });

  it("given auto disable and then auto enable, when the monitor runs, then it is on again and authorized by the user", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    await runCca(lab, commands, ["disable"]);
    // When
    await runCca(lab, commands, ["enable"]);
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await readFileOf(lab)).toMatchObject({
      enabled: true,
      unattended: true,
      authorizedBy: "the user, via cca auto enable",
    });
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
  });

  it("given no auto.json, when auto enable runs, then the file says the user authorized it, not default", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    await runCca(lab, commands, ["enable"]);
    // Then
    expect(await readFileOf(lab)).toMatchObject({ authorizedBy: "the user, via cca auto enable" });
  });
});

describe("the guard pause wins over the default", () => {
  it("given no auto.json and the guard paused, when the monitor runs, then it does not swap", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    const { GuardStateStore, emptyGuardState } = await import("../src/guard/guard-state.js");
    await new GuardStateStore(lab.paths.guardStateFile).save({
      ...emptyGuardState(),
      paused: {
        at: lab.clock.now().toISOString(),
        version: "2.1.400",
        reason: "mark-missing",
        detail: "marks missing: test",
      },
    });
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(run.out.join("\n")).toContain("paused by the guard");
    expect(await fileExists(lab)).toBe(false);
  });
});

describe("the first run tells the owner once", () => {
  it("given no auto.json and a notification that fails, when the monitor runs, then the swap still happens and it is not told again", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    commands.failWa = true;
    // When
    const first = await runCca(lab, commands, UNATTENDED);
    const second = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(first.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(await defaultOnEvents(lab)).toHaveLength(1);
    expect((await readAutoModes(lab.paths)).modes.migrations).toEqual([MARKER]);
    expect(second.exitCode).toBe(0);
    expect(await defaultOnEvents(lab)).toHaveLength(1);
  });

  it("given a read-only run (no --apply), when it runs with no auto.json, then nothing is announced and nothing is written", async () => {
    // Given
    const { lab, commands } = await dueSwapLab();
    // When
    await runCommand(lab, commands, ["auto", "--unattended", "--json"]);
    // Then
    expect(told(commands)).toEqual([]);
    expect((await readAutoModes(lab.paths)).found).toBe(false);
  });

  it("given no auto.json, when announceDefaultOn runs twice, then the first sends and records, the second does nothing", async () => {
    // Given
    const sandbox = await makeSandbox();
    const sent: string[] = [];
    const deps = {
      paths: sandbox.paths,
      clock: systemClock,
      notify: async (text: string) => {
        sent.push(text);
        return true;
      },
    };
    try {
      // When
      const first = await announceDefaultOn(deps);
      const second = await announceDefaultOn(deps);
      // Then
      expect(first).toBe(DefaultOnNotice.Sent);
      expect(second).toBe(DefaultOnNotice.Skipped);
      expect(sent).toHaveLength(1);
      expect((await readAutoModes(sandbox.paths)).modes.migrations).toEqual([MARKER]);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given an auto.json, when announceDefaultOn runs, then it does nothing and writes no marker", async () => {
    // Given
    const sandbox = await makeSandbox();
    const sent: string[] = [];
    try {
      await mkdir(dirname(sandbox.paths.autoConfigFile), { recursive: true });
      await writeFile(sandbox.paths.autoConfigFile, JSON.stringify({ ...defaultAutoConfig() }), {
        mode: 0o600,
      });
      // When
      const result = await announceDefaultOn({
        paths: sandbox.paths,
        clock: systemClock,
        notify: async (text) => {
          sent.push(text);
          return true;
        },
      });
      // Then
      expect(result).toBe(DefaultOnNotice.Skipped);
      expect(sent).toEqual([]);
      expect((await readAutoModes(sandbox.paths)).found).toBe(false);
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a notifier that throws, when announceDefaultOn runs, then it does not throw", async () => {
    // Given
    const sandbox = await makeSandbox();
    try {
      // When
      const result = await announceDefaultOn({
        paths: sandbox.paths,
        clock: systemClock,
        notify: async () => {
          throw new Error("down");
        },
      });
      // Then
      expect(result).toBe(DefaultOnNotice.Skipped);
    } finally {
      await sandbox.cleanup();
    }
  });
});
