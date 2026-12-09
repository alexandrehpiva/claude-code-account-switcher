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

  it("dado pasta sem oauthAccount, quando descobre, então marca sem login e não cria item nenhum", async () => {
    // Given
    const empty = box.folder("conta-vazia");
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

  it("dado pasta inexistente ou JSON quebrado, quando descobre, então não lança e não registra", async () => {
    // Given
    const broken = box.folder("quebrada");
    await writeClaudeJson(broken, OAUTH_A);
    await writeFile(join(broken, ".claude.json"), "{ isto nao e json", "utf8");

    // When
    const entries = await discoverAccounts([{ configDir: box.folder("nao-existe") }, { configDir: broken }], {
      userHome: box.userHome,
    });

    // Then
    expect(entries.map((entry) => entry.status)).toEqual(["no-login", "unreadable"]);
  });

  it("dado pasta com login, quando descobre, então deriva hash, org, e-mail mascarado e não copia UUID nem e-mail completo", async () => {
    // Given
    const folder = box.folder("work-a");
    await writeClaudeJson(folder, OAUTH_A);

    // When
    const [entry] = await discoverAccounts([{ configDir: folder }], { userHome: box.userHome });

    // Then
    const account = entry?.account;
    expect(account?.id).toBe("work-a");
    expect(account?.accountHash).toMatch(/^[0-9a-f]{6}$/);
    expect(account?.orgName).toBe("Equipe Ficticia");
    expect(account?.class).toBe("work");
    expect(account?.hasExtraUsage).toBe(true);
    expect(account?.emailMasked).toBe("a***@fictional-team.example");
    const serialized = JSON.stringify(entry);
    for (const planted of PLANTED_VALUES) expect(serialized).not.toContain(planted);
  });

  it("dado pasta nula, quando descobre, então lê o .claude.json do userHome (slot padrão)", async () => {
    // Given
    await writeClaudeJson(box.userHome, OAUTH_C);

    // When
    const [entry] = await discoverAccounts([{ configDir: null }], { userHome: box.userHome });

    // Then
    expect(entry?.account?.id).toBe("padrao");
    expect(entry?.account?.configDir).toBeNull();
    expect(entry?.account?.class).toBe("personal");
  });

  it("dado duas pastas com o mesmo accountUuid, quando registra, então o registro marca o grupo duplicado", async () => {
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

  it("dado conta já registrada, quando redescobre, então preserva id, rótulo, classe e vaulted do dono", async () => {
    // Given
    const folder = box.folder("minha-conta");
    await writeClaudeJson(folder, OAUTH_A);
    const first = mergeDiscovered(
      [],
      await discoverAccounts([{ configDir: folder }], { userHome: box.userHome }),
    );
    const edited = first.accounts.map((account) => ({
      ...account,
      label: "Meu rótulo",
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
    expect(again.updated).toEqual(["minha-conta"]);
    expect(again.accounts[0]).toMatchObject({ label: "Meu rótulo", class: "personal", vaulted: true });
  });

  it("dado config do assistente informado, quando lê as candidatas, então usa só backends claude-cli", async () => {
    // Given
    const configFile = join(box.root, "wa-config.json");
    await writeFile(
      configFile,
      JSON.stringify({
        assistant: {
          backends: [
            { id: "claude-1", kind: "claude-cli", configDir: null },
            { id: "claude-2", configDir: "/fake/pasta-b" },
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
      { id: "claude-2", configDir: "/fake/pasta-b" },
    ]);
  });

  it("dado várias contas, quando salva, então accounts.json tem modo 0600 e nenhum valor plantado", async () => {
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
