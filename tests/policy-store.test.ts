import { mkdir, readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PolicyError, PolicyStore } from "../src/policy/policy-store.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { makeSandbox, type Sandbox } from "./registry-support.js";

describe("policy: store", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
    await mkdir(box.home, { recursive: true });
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given no policy file, when loading, then the proposal is in effect and flagged as unconfirmed", async () => {
    // When
    const loaded = await new PolicyStore(box.paths.policyFile).load();

    // Then
    expect(loaded).toEqual({ policy: PROPOSED_POLICY, isProposal: true });
  });

  it("given a saved policy, when loading, then it returns it as confirmed", async () => {
    // Given
    const store = new PolicyStore(box.paths.policyFile);
    await store.init(PROPOSED_POLICY, false);

    // When
    const loaded = await store.load();

    // Then
    expect(loaded.isProposal).toBe(false);
    expect(loaded.policy).toEqual(PROPOSED_POLICY);
  });

  it("given broken JSON, when loading, then it refuses and keeps the file", async () => {
    // Given
    await writeFile(box.paths.policyFile, "{nope", "utf8");

    // When
    const result = new PolicyStore(box.paths.policyFile).load();

    // Then
    await expect(result).rejects.toBeInstanceOf(PolicyError);
    await expect(result).rejects.toThrow(/not valid JSON/);
    expect(await readFile(box.paths.policyFile, "utf8")).toBe("{nope");
  });

  it("given a file with the wrong shape, when loading, then the error names the fields, not the values", async () => {
    // Given
    await writeFile(
      box.paths.policyFile,
      JSON.stringify({ version: 2, defaultAllowed: { classes: ["work"] }, folderRules: "x" }),
      "utf8",
    );

    // When
    const result = new PolicyStore(box.paths.policyFile).load();

    // Then
    await expect(result).rejects.toThrow(/unexpected format \(fields: version/);
  });

  it("given an empty-path issue, when loading a non-object root, then the error says (root)", async () => {
    // Given
    await writeFile(box.paths.policyFile, "5", "utf8");

    // When / Then
    await expect(new PolicyStore(box.paths.policyFile).load()).rejects.toThrow(/\(root\)/);
  });

  it("given an existing policy, when init runs without force, then it returns false and keeps the file", async () => {
    // Given
    const store = new PolicyStore(box.paths.policyFile);
    await store.init(PROPOSED_POLICY, false);
    const before = await readFile(box.paths.policyFile, "utf8");
    const other = { ...PROPOSED_POLICY, defaultAllowed: { classes: [], ids: [] } };

    // When
    const written = await store.init(other, false);

    // Then
    expect(written).toBe(false);
    expect(await readFile(box.paths.policyFile, "utf8")).toBe(before);
  });

  it("given an existing policy, when init runs with force, then it overwrites", async () => {
    // Given
    const store = new PolicyStore(box.paths.policyFile);
    await store.init(PROPOSED_POLICY, false);
    const other = { ...PROPOSED_POLICY, defaultAllowed: { classes: [], ids: [] } };

    // When
    const written = await store.init(other, true);

    // Then
    expect(written).toBe(true);
    expect((await store.load()).policy.defaultAllowed).toEqual({ classes: [], ids: [] });
  });

  it("given a corrupted file, when init runs without force, then it does not overwrite it", async () => {
    // Given
    await writeFile(box.paths.policyFile, "{nope", "utf8");

    // When
    const written = await new PolicyStore(box.paths.policyFile).init(PROPOSED_POLICY, false);

    // Then
    expect(written).toBe(false);
    expect(await readFile(box.paths.policyFile, "utf8")).toBe("{nope");
  });
});
