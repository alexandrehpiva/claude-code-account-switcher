import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { runAppCommand } from "../src/app/session.js";
import { buildProgram } from "../src/cli/program.js";
import { AppDriver } from "./app-support.js";
import { MutableClock } from "./swap-helpers.js";

const ROOT = new URL("..", import.meta.url).pathname;

function commandPaths(
  command: Command,
  prefix: readonly string[] = [],
): { path: string; command: Command }[] {
  return command.commands.flatMap((child) => {
    const path = [...prefix, child.name()];
    return [{ path: path.join(" "), command: child }, ...commandPaths(child, path)];
  });
}

async function sourceFiles(folder: string): Promise<string[]> {
  const entries = await readdir(join(ROOT, folder), { withFileTypes: true, recursive: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The commands that offer the app mode. A new one is a decision: it must be added here on purpose. */
const APP_MODE_COMMANDS = [
  "swap",
  "account add",
  "account rename",
  "account set-class",
  "account set-auto-swap",
  "account remove",
  "settings set",
  "auto enable",
  "auto disable",
  "policy set",
  "priority start",
  "priority stop",
  "priority extend",
];

describe("the app mode is offered only where it was decided", () => {
  it("given the real command tree, when listing the commands with --events, then they are exactly the decided ones and never mcp, hooks, schedulers or limit-hit", () => {
    // Given
    const program = buildProgram();
    // When
    const withEvents = commandPaths(program)
      .filter(({ command }) => command.options.some((option) => option.long === "--events"))
      .map(({ path }) => path)
      .sort();
    // Then
    expect(withEvents).toEqual([...APP_MODE_COMMANDS].sort());
    expect(withEvents).not.toContain("mcp");
    expect(withEvents.some((path) => path.startsWith("limit-hit") || path.startsWith("guard"))).toBe(false);
    expect(
      withEvents.some((path) => path.startsWith("auto") && !["auto enable", "auto disable"].includes(path)),
    ).toBe(false);
  });

  it("given the notification commands the app reads, when listing their options, then they offer --json and no app mode, so they can never ask for or give a confirmation", () => {
    // Given
    const program = buildProgram();
    const commands = commandPaths(program).filter(
      ({ path }) => path === "notify status" || path === "notify test",
    );
    // When
    const options = commands.map(({ path, command }) => ({
      path,
      json: command.options.some((option) => option.long === "--json"),
      events: command.options.some((option) => option.long === "--events"),
    }));
    // Then
    expect(options).toEqual([
      { path: "notify status", json: true, events: false },
      { path: "notify test", json: true, events: false },
    ]);
  });

  it("given the MCP server and its tools, when read, then they never import the confirmation, the app session or the app origin", async () => {
    // Given
    const files = await sourceFiles("src/mcp");
    // When
    const texts = await Promise.all(files.map((file) => readFile(file, "utf8")));
    // Then
    for (const text of texts) {
      expect(text).not.toMatch(/app\/(confirmation|session|channel|swap-app|audit)/);
      expect(text).not.toContain("Origin.App");
      expect(text).not.toContain("AppConfirmer");
    }
    const command = await readFile(join(ROOT, "src/cli/mcp-commands.ts"), "utf8");
    expect(command).not.toMatch(/app\/(confirmation|session|channel|swap-app|audit)/);
  });

  it("given the scheduler jobs, the limit hook and the guard, when their command lines are read, then none uses the app mode", async () => {
    // Given
    const files = [
      ...(await sourceFiles("src/auto")),
      ...(await sourceFiles("src/guard")),
      ...(await sourceFiles("src/router")),
      join(ROOT, "scripts/on-limit-hook.sh"),
    ];
    // When / Then
    for (const file of files) {
      const text = await readFile(file, "utf8");
      expect(text, file).not.toContain("--events");
    }
  });

  it("given the origin app, when searching the sources, then only the app protocol code sets it", async () => {
    // Given
    const files = (await sourceFiles("src")).filter(
      (file) => !file.includes("/src/app/") && !file.endsWith("core/origin.ts"),
    );
    // When / Then
    for (const file of files) {
      const text = await readFile(file, "utf8");
      expect(text, file).not.toContain("Origin.App");
    }
  });
});

describe("runAppCommand", () => {
  const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));

  function runtime(driver: AppDriver) {
    return { io: driver.io, setExitCode: driver.setExitCode, clock, input: driver.input };
  }

  it("given no --events, when the work asks for the app's confirmation, then it refuses with invalid-input instead of reading standard input", async () => {
    // Given
    const driver = new AppDriver();
    // When
    await runAppCommand(
      runtime(driver),
      { json: true },
      async (app) => {
        await app.confirm({ action: "swap", summary: "x" });
        return { version: 1 };
      },
      () => [],
    );
    // Then
    expect(driver.error()?.code).toBe("invalid-input");
    expect(driver.exitCode).toBe(2);
  });

  it("given an --events value other than jsonl, when run, then it is invalid-input and the work never starts", async () => {
    // Given
    const driver = new AppDriver();
    let started = false;
    // When
    await runAppCommand(
      runtime(driver),
      { events: "xml" },
      async () => {
        started = true;
        return { version: 1 };
      },
      () => [],
    );
    // Then
    expect(started).toBe(false);
    expect(driver.error()?.code).toBe("invalid-input");
  });

  it("given neither --json nor --events, when the work succeeds, then the human lines are printed; when it fails, the message goes to stderr with the exit code", async () => {
    // Given
    const ok = new AppDriver();
    const bad = new AppDriver();
    // When
    await runAppCommand(
      runtime(ok),
      {},
      async () => ({ version: 1, name: "x" }),
      (p) => [`done ${String(p.name)}`],
    );
    await runAppCommand(
      runtime(bad),
      {},
      async () => {
        throw new Error("secret detail");
      },
      () => [],
    );
    // Then
    expect(ok.printed).toEqual(["done x"]);
    expect(bad.printed).toEqual([]);
    expect(bad.stderr.join("")).not.toContain("secret detail");
    expect(bad.exitCode).toBe(1);
  });

  it("given the app mode, when the work succeeds, then the last line is a result event and no human text is printed", async () => {
    // Given
    const driver = new AppDriver();
    // When
    await runAppCommand(
      runtime(driver),
      { events: "jsonl" },
      async (app) => {
        app.emit("started", { id: "x" });
        return { version: 1, ok: true };
      },
      () => ["human text"],
    );
    // Then
    expect(driver.events()).toEqual(["started", "result"]);
    expect(driver.printed.join("")).not.toContain("human text");
  });
});
