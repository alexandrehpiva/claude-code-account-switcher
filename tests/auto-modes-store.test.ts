import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultAutoModes, readAutoModes, updateAutoModes } from "../src/auto/modes-store.js";
import { makeSandbox } from "./registry-support.js";

async function withSandbox<T>(
  body: (sandbox: Awaited<ReturnType<typeof makeSandbox>>) => Promise<T>,
): Promise<T> {
  const sandbox = await makeSandbox();
  try {
    return await body(sandbox);
  } finally {
    await sandbox.cleanup();
  }
}

async function put(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, { mode: 0o600 });
}

describe("auto-modes.json: reading", () => {
  it("given no file, when it is read, then it is the defaults and nothing is created", () =>
    withSandbox(async ({ paths }) => {
      // When
      const reading = await readAutoModes(paths);

      // Then
      expect(reading).toEqual({ modes: defaultAutoModes(), problem: false, found: false });
      expect(reading.modes).toEqual({
        version: 1,
        mode: "default",
        notifyOnly: false,
        respectManualMinutes: 0,
        weekExpiryEnabled: true,
        balance: { spreadPoints: 25, floorPercent: 15, weekWeight: 1.5 },
        excludedAccounts: [],
        migrations: [],
      });
      await expect(stat(paths.autoModesFile)).rejects.toThrow();
    }));

  it("given a file with only the version and one field, when it is read, then the rest takes the defaults", () =>
    withSandbox(async ({ paths }) => {
      // Given
      await put(
        paths.autoModesFile,
        JSON.stringify({ version: 1, weekExpiryEnabled: false, balance: { spreadPoints: 30 } }),
      );

      // When
      const reading = await readAutoModes(paths);

      // Then
      expect(reading.problem).toBe(false);
      expect(reading.modes).toMatchObject({
        weekExpiryEnabled: false,
        mode: "default",
        balance: { spreadPoints: 30, floorPercent: 15, weekWeight: 1.5 },
      });
    }));

  it.each([
    ["broken JSON", "{ not json"],
    ["an unknown field (strict)", JSON.stringify({ version: 1, surprise: true })],
    ["a wrong type", JSON.stringify({ version: 1, notifyOnly: "yes" })],
    ["an unknown mode", JSON.stringify({ version: 1, mode: "greedy" })],
    ["a newer version", JSON.stringify({ version: 2, weekExpiryEnabled: false })],
    ["an array", "[]"],
  ])(
    "given %s, when it is read, then it is ignored with the defaults and a problem flag, without throwing",
    (_name, content) =>
      withSandbox(async ({ paths }) => {
        // Given
        await put(paths.autoModesFile, content);

        // When
        const reading = await readAutoModes(paths);

        // Then
        expect(reading).toEqual({ modes: defaultAutoModes(), problem: true, found: true });
      }),
  );
});

describe("auto-modes.json: updating", () => {
  it("given no file, when it is updated, then the file is written private, version 1, with the change", () =>
    withSandbox(async ({ paths }) => {
      // When
      const next = await updateAutoModes(paths, (current) => ({ ...current, weekExpiryEnabled: false }));

      // Then
      expect(next.weekExpiryEnabled).toBe(false);
      const text = JSON.parse(await readFile(paths.autoModesFile, "utf8"));
      expect(text).toMatchObject({ version: 1, weekExpiryEnabled: false });
      expect((await stat(paths.autoModesFile)).mode & 0o777).toBe(0o600);
    }));

  it("given an update that changes nothing, when it runs on no file, then no file appears", () =>
    withSandbox(async ({ paths }) => {
      // When
      await updateAutoModes(paths, (current) => current);

      // Then
      await expect(stat(paths.autoModesFile)).rejects.toThrow();
    }));

  it("given a file from a newer cca, when it is updated, then it refuses and the file is untouched", () =>
    withSandbox(async ({ paths }) => {
      // Given
      const original = JSON.stringify({ version: 2, future: true });
      await put(paths.autoModesFile, original);

      // When / Then
      await expect(updateAutoModes(paths, (current) => ({ ...current, notifyOnly: true }))).rejects.toThrow(
        "I did not touch it",
      );
      expect(await readFile(paths.autoModesFile, "utf8")).toBe(original);
    }));

  it("given many updates at once, when they all finish, then every one is applied (the lock serialises them)", () =>
    withSandbox(async ({ paths }) => {
      // When
      await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          updateAutoModes(paths, (current) => ({
            ...current,
            migrations: [...current.migrations, `m${index}`],
          })),
        ),
      );

      // Then
      const { modes } = await readAutoModes(paths);
      expect([...modes.migrations].sort()).toEqual(
        Array.from({ length: 12 }, (_, index) => `m${index}`).sort(),
      );
    }));

  it("given a mutator that returns an invalid value, when it is updated, then it throws and the file is untouched", () =>
    withSandbox(async ({ paths }) => {
      // Given
      await updateAutoModes(paths, (current) => ({ ...current, notifyOnly: true }));
      const before = await readFile(paths.autoModesFile, "utf8");

      // When / Then
      await expect(
        updateAutoModes(paths, (current) => ({ ...current, respectManualMinutes: -1 })),
      ).rejects.toThrow();
      expect(await readFile(paths.autoModesFile, "utf8")).toBe(before);
    }));
});
