import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  candidatesFromAssistantConfig,
  discoverAccounts,
  mergeDiscovered,
} from "../src/registry/discover.js";
import { groupDuplicates } from "../src/registry/duplicates.js";
import { RegistryStore } from "../src/registry/store.js";
import {
  makeSandbox,
  OAUTH_A,
  OAUTH_B,
  OAUTH_C,
  PLANTED_VALUES,
  type Sandbox,
  writeClaudeJson,
} from "./registry-support.js";

describe("registry: discover", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given a folder without oauthAccount, when discovering, then it flags no login and creates no item", async () => {
    // Given
    const empty = box.folder("empty-account");
    await writeClaudeJson(empty, null);

    // When
    const entries = await discoverAccounts([{ configDir: empty }], { userHome: box.userHome });
    const merged = mergeDiscovered([], entries);

    // Then
    expect(entries.map((entry) => entry.status)).toEqual(["no-login"]);
    expect(entries[0]?.account).toBeUndefined();
    expect(merged.accounts).toEqual([]);
    await expect(readdir(box.home)).rejects.toThrow();
  });

  it("given a missing folder or broken JSON, when discovering, then it does not throw and registers nothing", async () => {
    // Given
    const broken = box.folder("broken");
    await writeClaudeJson(broken, OAUTH_A);
    await writeFile(join(broken, ".claude.json"), "{ this is not json", "utf8");

    // When
    const entries = await discoverAccounts(
      [{ configDir: box.folder("does-not-exist") }, { configDir: broken }],
      {
        userHome: box.userHome,
      },
    );

    // Then
    expect(entries.map((entry) => entry.status)).toEqual(["no-login", "unreadable"]);
  });

  it("given a folder with a login, when discovering, then it derives hash, org and masked email and copies neither the UUID nor the full email", async () => {
    // Given
    const folder = box.folder("work-a");
    await writeClaudeJson(folder, OAUTH_A);

    // When
    const [entry] = await discoverAccounts([{ configDir: folder }], { userHome: box.userHome });

    // Then
    const account = entry?.account;
    expect(account?.id).toBe("work-a");
    expect(account?.accountHash).toMatch(/^[0-9a-f]{6}$/);
    expect(account?.orgName).toBe("Fictional Team");
    expect(account?.class).toBe("work");
    expect(account?.hasExtraUsage).toBe(true);
    expect(account?.emailMasked).toBe("a***@fictional-team.example");
    const serialized = JSON.stringify(entry);
    for (const planted of PLANTED_VALUES) expect(serialized).not.toContain(planted);
  });

  it("given a null folder, when discovering, then it reads the .claude.json of userHome (default slot)", async () => {
    // Given
    await writeClaudeJson(box.userHome, OAUTH_C);

    // When
    const [entry] = await discoverAccounts([{ configDir: null }], { userHome: box.userHome });

    // Then
    expect(entry?.account?.id).toBe("default");
    expect(entry?.account?.configDir).toBeNull();
    expect(entry?.account?.class).toBe("personal");
  });

  it("given two folders with the same accountUuid, when registering, then the registry flags the duplicate group", async () => {
    // Given
    const first = box.folder("claude-1");
    const second = box.folder("claude-3");
    const third = box.folder("claude-2");
    await writeClaudeJson(first, OAUTH_A);
    await writeClaudeJson(second, OAUTH_A);
    await writeClaudeJson(third, OAUTH_B);
    const store = new RegistryStore(box.paths.registryFile);

    // When
    const entries = await discoverAccounts(
      [{ configDir: first }, { configDir: second }, { configDir: third }],
      { userHome: box.userHome },
    );
    const merged = mergeDiscovered([], entries);
    const saved = await store.save(merged.accounts);

    // Then
    expect(saved.duplicateGroups).toHaveLength(1);
    expect(saved.duplicateGroups?.[0]?.accountIds).toEqual(["claude-1", "claude-3"]);
    expect((await store.load()).duplicateGroups).toEqual(saved.duplicateGroups);
    expect(groupDuplicates(merged.accounts)).toHaveLength(1);
  });

  it("given an already registered account, when rediscovering, then it preserves the user's id, label, class and vaulted", async () => {
    // Given
    const folder = box.folder("my-account");
    await writeClaudeJson(folder, OAUTH_A);
    const first = mergeDiscovered(
      [],
      await discoverAccounts([{ configDir: folder }], { userHome: box.userHome }),
    );
    const edited = first.accounts.map((account) => ({
      ...account,
      label: "My label",
      class: "personal" as const,
      vaulted: true,
    }));

    // When
    const again = mergeDiscovered(
      edited,
      await discoverAccounts([{ configDir: folder }], { userHome: box.userHome }),
    );

    // Then
    expect(again.added).toEqual([]);
    expect(again.updated).toEqual(["my-account"]);
    expect(again.accounts[0]).toMatchObject({ label: "My label", class: "personal", vaulted: true });
  });

  it("given an assistant config, when reading the candidates, then it uses only claude-cli backends", async () => {
    // Given
    const configFile = join(box.root, "wa-config.json");
    await writeFile(
      configFile,
      JSON.stringify({
        assistant: {
          backends: [
            { id: "claude-1", kind: "claude-cli", configDir: null },
            { id: "claude-2", configDir: "/fake/folder-b" },
            { id: "other-agent", kind: "agent-cli", workDir: "/fake/cursor" },
          ],
        },
      }),
      "utf8",
    );

    // When
    const candidates = await candidatesFromAssistantConfig(configFile);

    // Then
    expect(candidates).toEqual([
      { id: "claude-1", configDir: null },
      { id: "claude-2", configDir: "/fake/folder-b" },
    ]);
  });

  it("given several accounts, when saving, then accounts.json has mode 0600 and no planted value", async () => {
    // Given
    const folders = [box.folder("a"), box.folder("b"), box.folder("c")];
    await writeClaudeJson(folders[0] ?? "", OAUTH_A);
    await writeClaudeJson(folders[1] ?? "", OAUTH_B);
    await writeClaudeJson(folders[2] ?? "", OAUTH_C);
    const entries = await discoverAccounts(
      folders.map((configDir) => ({ configDir })),
      { userHome: box.userHome },
    );

    // When
    await new RegistryStore(box.paths.registryFile).save(mergeDiscovered([], entries).accounts);

    // Then
    const text = await readFile(box.paths.registryFile, "utf8");
    for (const planted of PLANTED_VALUES) expect(text).not.toContain(planted);
    const { stat } = await import("node:fs/promises");
    expect((await stat(box.paths.registryFile)).mode & 0o777).toBe(0o600);
  });
});
