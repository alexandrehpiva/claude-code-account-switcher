import { mkdir, readdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isNotFound, readJsonIfExists, withFileLock, writeJsonAtomic } from "../src/registry/atomic-file.js";
import { UserFacingError } from "../src/registry/user-error.js";
import { makeSandbox, type Sandbox } from "./registry-support.js";

describe("registry: atomic file helpers", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
    await mkdir(box.home, { recursive: true });
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given a missing file, when reading JSON, then it returns undefined", async () => {
    expect(await readJsonIfExists(join(box.home, "missing.json"))).toBeUndefined();
  });

  it("given broken JSON, when reading, then it throws a SyntaxError", async () => {
    // Given
    const file = join(box.home, "broken.json");
    await writeFile(file, "{not json", "utf8");

    // When / Then
    await expect(readJsonIfExists(file)).rejects.toBeInstanceOf(SyntaxError);
  });

  it("given a path that is a directory, when reading, then the non-ENOENT error propagates", async () => {
    // Given
    const dir = join(box.home, "a-folder");
    await mkdir(dir);

    // When / Then
    await expect(readJsonIfExists(dir)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("given data, when writing atomically into a new folder, then the file is private and no temporary file remains", async () => {
    // Given
    const file = join(box.home, "nested", "deep", "data.json");

    // When
    await writeJsonAtomic(file, { a: 1 });

    // Then
    expect(await readJsonIfExists(file)).toEqual({ a: 1 });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(join(box.home, "nested"))).mode & 0o777).toBe(0o700);
    expect(await readdir(join(box.home, "nested", "deep"))).toEqual(["data.json"]);
  });

  it("given a target that is a non-empty directory, when writing, then it fails and cleans the temporary file", async () => {
    // Given
    const file = join(box.home, "target");
    await mkdir(join(file, "child"), { recursive: true });

    // When
    const result = writeJsonAtomic(file, { a: 1 });

    // Then
    await expect(result).rejects.toBeDefined();
    expect((await readdir(box.home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("given a free lock, when running work, then it returns the result and releases the lock", async () => {
    // Given
    const file = join(box.home, "guarded.json");

    // When
    const result = await withFileLock(file, async () => 42);

    // Then
    expect(result).toBe(42);
    expect(await readdir(box.home)).not.toContain("guarded.json.lock");
  });

  it("given work that throws, when it fails, then the lock is still released", async () => {
    // Given
    const file = join(box.home, "guarded.json");

    // When
    const failing = withFileLock(file, async () => {
      throw new Error("boom");
    });

    // Then
    await expect(failing).rejects.toThrow("boom");
    expect(await readdir(box.home)).not.toContain("guarded.json.lock");
  });

  it("given two concurrent holders, when both run, then they never overlap", async () => {
    // Given
    const file = join(box.home, "serial.json");
    const log: string[] = [];
    const hold = (name: string) =>
      withFileLock(file, async () => {
        log.push(`${name}:start`);
        await new Promise((resolve) => setTimeout(resolve, 60));
        log.push(`${name}:end`);
      });

    // When
    await Promise.all([hold("a"), hold("b")]);

    // Then
    expect(log[0]?.endsWith(":start")).toBe(true);
    expect(log[1]).toBe(`${log[0]?.split(":")[0]}:end`);
  });

  it("given a stale lock left by a dead process, when locking, then it takes the lock over", async () => {
    // Given
    const file = join(box.home, "stale.json");
    const lockFile = `${file}.lock`;
    await writeFile(lockFile, "", "utf8");
    const old = new Date(Date.now() - 60_000);
    await utimes(lockFile, old, old);

    // When
    const result = await withFileLock(file, async () => "ok");

    // Then
    expect(result).toBe("ok");
  });

  it("given a fresh lock that never goes away, when waiting too long, then it gives a friendly error", async () => {
    // Given
    const file = join(box.home, "busy.json");
    const lockFile = `${file}.lock`;
    await writeFile(lockFile, "", "utf8");
    const keepFresh = setInterval(() => {
      const now = new Date();
      void utimes(lockFile, now, now).catch(() => undefined);
    }, 200);

    // When
    const result = withFileLock(file, async () => "never");

    // Then
    try {
      await expect(result).rejects.toBeInstanceOf(UserFacingError);
      await expect(result).rejects.toThrow(/Another cca is writing/);
    } finally {
      clearInterval(keepFresh);
    }
    expect(await readFile(lockFile, "utf8")).toBe("");
  }, 10_000);

  it("given a lock path whose parent is a file, when locking, then the unexpected error propagates", async () => {
    // Given
    const blocker = join(box.home, "blocker");
    await writeFile(blocker, "x", "utf8");

    // When / Then
    await expect(withFileLock(join(blocker, "inner.json"), async () => 1)).rejects.toBeDefined();
  });

  it("given error shapes, when checking not-found, then only ENOENT matches", () => {
    expect(isNotFound({ code: "ENOENT" })).toBe(true);
    expect(isNotFound({ code: "EACCES" })).toBe(false);
    expect(isNotFound(new Error("x"))).toBe(false);
    expect(isNotFound(null)).toBe(false);
    expect(isNotFound("ENOENT")).toBe(false);
  });
});
