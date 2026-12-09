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

  it("dado arquivo ausente, quando carrega, então devolve registro vazio", async () => {
    // When
    const registry = await new RegistryStore(box.paths.registryFile).load();

    // Then
    expect(registry).toEqual({ version: 1, accounts: [] });
  });

  it("dado contas, quando salva, então grava e recarrega iguais e não deixa arquivo temporário", async () => {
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

  it("dado campo extra no arquivo (e-mail completo colado à mão), quando carrega, então recusa citando o campo e não o valor", async () => {
    // Given
    await new RegistryStore(box.paths.registryFile).save([makeAccount({ id: "a" })]);
    const document = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    document.accounts[0].emailAddress = "pessoa.completa@exemplo.example";
    await writeFile(box.paths.registryFile, JSON.stringify(document), "utf8");

    // When
    const result = new RegistryStore(box.paths.registryFile).load();

    // Then
    await expect(result).rejects.toBeInstanceOf(RegistryError);
    await expect(result).rejects.not.toThrow(/pessoa\.completa/);
  });

  it("dado JSON quebrado, quando carrega, então erro em português sem mexer no arquivo", async () => {
    // Given
    await new RegistryStore(box.paths.registryFile).save([]);
    await writeFile(box.paths.registryFile, "{ quebrado", "utf8");

    // When / Then
    await expect(new RegistryStore(box.paths.registryFile).load()).rejects.toThrow("não é um JSON válido");
    expect(await readFile(box.paths.registryFile, "utf8")).toBe("{ quebrado");
  });
});
