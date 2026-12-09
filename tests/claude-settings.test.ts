import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { UserFacingError } from "../src/registry/user-error.js";
import {
  backupSettings,
  claudeSettingsFile,
  fileMode,
  isObject,
  readJsonObject,
  withSettingsLock,
  writeJsonAtomic,
} from "../src/settings/claude-settings.js";
import { makeSandbox, NOW, type Sandbox } from "./registry-support.js";

describe("settings: claude-settings helpers", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
    await mkdir(box.home, { recursive: true });
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given values of several kinds, when checking isObject, then only plain objects pass", () => {
    expect(isObject({})).toBe(true);
    expect(isObject([])).toBe(false);
    expect(isObject(null)).toBe(false);
    expect(isObject("text")).toBe(false);
  });

  it("given the paths, when locating settings, then it points inside the user's .claude folder", () => {
    expect(claudeSettingsFile(box.paths)).toBe(join(box.userHome, ".claude", "settings.json"));
  });

  it("given a missing file, when reading, then it returns null", async () => {
    expect(await readJsonObject(join(box.home, "nope.json"))).toBeNull();
  });

  it("given a valid object, when reading, then it returns the parsed object", async () => {
    // Given
    const file = join(box.home, "s.json");
    await writeFile(file, JSON.stringify({ env: { A: "1" } }), "utf8");

    // When / Then
    expect(await readJsonObject(file)).toEqual({ env: { A: "1" } });
  });

  it("given invalid JSON, when reading, then it refuses and leaves the file untouched", async () => {
    // Given
    const file = join(box.home, "s.json");
    await writeFile(file, "{oops", "utf8");

    // When
    const result = readJsonObject(file);

    // Then
    await expect(result).rejects.toBeInstanceOf(UserFacingError);
    await expect(result).rejects.toThrow(/not valid JSON/);
    expect(await readFile(file, "utf8")).toBe("{oops");
  });

  it("given a JSON array, when reading, then it refuses because it is not an object", async () => {
    // Given
    const file = join(box.home, "s.json");
    await writeFile(file, "[1,2]", "utf8");

    // When / Then
    await expect(readJsonObject(file)).rejects.toThrow(/not a JSON object/);
  });

  it("given a path that is a directory, when reading, then the non-ENOENT error propagates", async () => {
    // Given
    const dir = join(box.home, "folder");
    await mkdir(dir);

    // When / Then
    await expect(readJsonObject(dir)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("given a value and a mode, when writing atomically, then the file has that mode and no temp remains", async () => {
    // Given
    const file = join(box.home, "deep", "s.json");

    // When
    await writeJsonAtomic(file, { a: 1 }, 0o640);

    // Then
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ a: 1 });
    expect((await stat(file)).mode & 0o777).toBe(0o640);
    expect(await readdir(dirname(file))).toEqual(["s.json"]);
  });

  it("given an existing file, when asking its mode, then it returns the real mode; a missing file yields 0600", async () => {
    // Given
    const file = join(box.home, "m.json");
    await writeJsonAtomic(file, {}, 0o644);

    // When / Then
    expect(await fileMode(file)).toBe(0o644);
    expect(await fileMode(join(box.home, "absent.json"))).toBe(0o600);
  });

  it("given a settings file, when backing up, then the copy is private, timestamped and identical", async () => {
    // Given
    const source = claudeSettingsFile(box.paths);
    await mkdir(dirname(source), { recursive: true });
    await writeFile(source, '{"env":{"K":"v"}}\n', "utf8");

    // When
    const backup = await backupSettings(box.paths, NOW);

    // Then
    expect(backup).toBe(join(box.home, "backups", "claude-settings.json.2026-12-07T15-00-00.000Z"));
    expect(await readFile(backup, "utf8")).toBe('{"env":{"K":"v"}}\n');
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
  });

  it("given the settings lock, when two writers run, then it serializes them and keeps the lock in cca's folder", async () => {
    // Given
    const order: string[] = [];
    const writer = (name: string) =>
      withSettingsLock(box.paths, async () => {
        order.push(`${name}:in`);
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push(`${name}:out`);
      });

    // When
    await Promise.all([writer("a"), writer("b")]);

    // Then
    expect(order[1]).toBe(`${order[0]?.split(":")[0]}:out`);
    expect(await readdir(box.home)).not.toContain("claude-settings.lock");
  });
});
