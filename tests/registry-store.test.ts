import { readdir, readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RegistryError, RegistryStore } from "../src/registry/store.js";
import { makeAccount, makeSandbox, type Sandbox } from "./registry-support.js";

describe("registry: store", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given a missing file, when loading, then it returns an empty registry", async () => {
    // When
    const registry = await new RegistryStore(box.paths.registryFile).load();

    // Then
    expect(registry).toEqual({ version: 1, accounts: [] });
  });

  it("given accounts, when saving, then it writes and reloads them identical and leaves no temporary file", async () => {
    // Given
    const store = new RegistryStore(box.paths.registryFile);
    const accounts = [
      makeAccount({ id: "a", accountHash: "abcdef" }),
      makeAccount({ id: "b", class: "personal" }),
    ];

    // When
    await store.save(accounts);

    // Then
    expect((await store.load()).accounts).toEqual(accounts);
    expect(
      (await readdir(box.home)).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")),
    ).toEqual([]);
  });

  it("given an extra field in the file (full email pasted by hand), when loading, then it refuses naming the field and not the value", async () => {
    // Given
    await new RegistryStore(box.paths.registryFile).save([makeAccount({ id: "a" })]);
    const document = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    document.accounts[0].emailAddress = "full.person@example.invalid";
    await writeFile(box.paths.registryFile, JSON.stringify(document), "utf8");

    // When
    const result = new RegistryStore(box.paths.registryFile).load();

    // Then
    await expect(result).rejects.toBeInstanceOf(RegistryError);
    await expect(result).rejects.not.toThrow(/full\.person/);
  });

  it("given broken JSON, when loading, then it fails with a clear error and leaves the file untouched", async () => {
    // Given
    await new RegistryStore(box.paths.registryFile).save([]);
    await writeFile(box.paths.registryFile, "{ broken", "utf8");

    // When / Then
    await expect(new RegistryStore(box.paths.registryFile).load()).rejects.toThrow("is not valid JSON");
    expect(await readFile(box.paths.registryFile, "utf8")).toBe("{ broken");
  });
});
