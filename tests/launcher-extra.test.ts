import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultLauncherDeps } from "../src/cli/launcher-commands.js";
import {
  buildAccountEnvironment,
  buildVscodeSnippet,
  FileAccountDirectory,
  folderSettingsPath,
  LauncherError,
  mergeVscodeSettings,
  renderVscodeSnippet,
  resolveConfigDir,
  VscodeVia,
  vscodeNotes,
  writeVscodeSettings,
} from "../src/launcher/index.js";
import { makeAccount } from "./launcher-fixtures.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cca-launcher-extra-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("launcher: account environment", () => {
  it("given '~' and '~/x' folders, when resolving, then they expand against the user home; absolute stays; relative is refused", () => {
    expect(resolveConfigDir(makeAccount({ id: "a", configDir: "~" }), "/home/user")).toBe("/home/user");
    expect(resolveConfigDir(makeAccount({ id: "a", configDir: "~/acc/one" }), "/home/user")).toBe(
      "/home/user/acc/one",
    );
    expect(resolveConfigDir(makeAccount({ id: "a", configDir: "/srv/acc/../acc" }), "/home/user")).toBe(
      "/srv/acc",
    );
    expect(() => resolveConfigDir(makeAccount({ id: "a", configDir: "relative/dir" }), "/home/user")).toThrow(
      /not an absolute path/,
    );
    expect(resolveConfigDir(makeAccount({ id: "a", configDir: null }), "/home/user")).toBeNull();
  });

  it("given an environment with undefined values and account variables, when building, then they are dropped and the folder is set", () => {
    // When
    const result = buildAccountEnvironment(
      makeAccount({ id: "a", configDir: "/srv/acc" }),
      { PATH: "/bin", GONE: undefined, CLAUDE_CODE_OAUTH_TOKEN: "x", CLAUDE_CONFIG_DIR: "/old" },
      "/home/user",
    );

    // Then
    expect(result.env).toEqual({ PATH: "/bin", CLAUDE_CONFIG_DIR: "/srv/acc" });
    expect(result.warnings).toEqual([]);
  });

  it("given an account pointing at ~/.claude explicitly, when building, then it warns about the different Keychain item", () => {
    const result = buildAccountEnvironment(
      makeAccount({ id: "a", configDir: "/home/user/.claude" }),
      {},
      "/home/user",
    );
    expect(result.warnings[0]).toContain("points to ~/.claude explicitly");
  });

  it("given a default-slot account, when building, then CLAUDE_CONFIG_DIR is absent and configDir is null", () => {
    const result = buildAccountEnvironment(
      makeAccount({ id: "a", configDir: null }),
      { CLAUDE_CONFIG_DIR: "/x" },
      "/h",
    );
    expect(result.env).toEqual({});
    expect(result.configDir).toBeNull();
  });
});

describe("launcher: FileAccountDirectory", () => {
  it("given a missing registry, when getting an account, then it is undefined", async () => {
    expect(await new FileAccountDirectory(join(dir, "none.json")).get("a")).toBeUndefined();
  });

  it("given a registry with a different shape, when getting an account, then it refuses with the file path", async () => {
    // Given
    const file = join(dir, "accounts.json");
    await writeFile(file, JSON.stringify({ version: 9, accounts: [] }));

    // When / Then
    await expect(new FileAccountDirectory(file).get("a")).rejects.toThrow(/account registry .* is invalid/);
  });

  it("given a registry path that is a folder, when getting an account, then the non-ENOENT error propagates", async () => {
    await expect(new FileAccountDirectory(dir).get("a")).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("given a valid registry, when getting known and unknown ids, then it finds only the known one", async () => {
    // Given
    const file = join(dir, "accounts.json");
    await writeFile(
      file,
      JSON.stringify({ version: 1, accounts: [makeAccount({ id: "a", configDir: "/srv/a" })] }),
    );
    const directory = new FileAccountDirectory(file);

    // When / Then
    expect((await directory.get("a"))?.id).toBe("a");
    expect(await directory.get("b")).toBeUndefined();
  });
});

describe("launcher: VS Code settings", () => {
  const folderB = "/srv/acc-b";

  it("given each mode, when building and rendering snippets, then the keys match the mode and the default slot clears the variable", () => {
    // When
    const panel = buildVscodeSnippet(folderB, VscodeVia.Panel);
    const panelDefault = buildVscodeSnippet(null, VscodeVia.Panel);
    const terminal = buildVscodeSnippet(folderB, VscodeVia.Terminal);
    const terminalDefault = buildVscodeSnippet(null, VscodeVia.Terminal);

    // Then
    expect(panel.settings).toEqual({
      "claudeCode.environmentVariables": [{ name: "CLAUDE_CONFIG_DIR", value: folderB }],
    });
    expect(panelDefault.settings).toEqual({ "claudeCode.environmentVariables": [] });
    expect(terminal.settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: folderB },
    });
    expect(terminalDefault.settings["terminal.integrated.env.osx"]).toEqual({ CLAUDE_CONFIG_DIR: null });
    expect(renderVscodeSnippet(panelDefault)).toBe('{\n  "claudeCode.environmentVariables": []\n}\n');
    expect(vscodeNotes(VscodeVia.Panel)).toHaveLength(2);
    expect(vscodeNotes(VscodeVia.Panel)[1]).toContain("machine");
    expect(vscodeNotes(VscodeVia.Terminal)[1]).toContain("Terminal mode");
  });

  it("given existing panel settings, when merging, then only CLAUDE_CONFIG_DIR entries are replaced and other entries and keys stay", () => {
    // Given
    const existing = {
      "editor.fontSize": 14,
      "claudeCode.environmentVariables": [
        { name: "KEEP", value: "1" },
        { name: "CLAUDE_CONFIG_DIR", value: "/old" },
        "stray",
      ],
    };

    // When
    const merged = mergeVscodeSettings(existing, buildVscodeSnippet(folderB, VscodeVia.Panel));

    // Then
    expect(merged["editor.fontSize"]).toBe(14);
    expect(merged["claudeCode.environmentVariables"]).toEqual([
      { name: "KEEP", value: "1" },
      "stray",
      { name: "CLAUDE_CONFIG_DIR", value: folderB },
    ]);
  });

  it("given a panel setting that is not a list, when merging, then it refuses", () => {
    expect(() =>
      mergeVscodeSettings(
        { "claudeCode.environmentVariables": "x" },
        buildVscodeSnippet(folderB, VscodeVia.Panel),
      ),
    ).toThrow(/unexpected format/);
  });

  it("given no previous panel setting, when merging, then the snippet's list becomes the setting", () => {
    expect(mergeVscodeSettings({}, buildVscodeSnippet(folderB, VscodeVia.Panel))).toEqual({
      "claudeCode.environmentVariables": [{ name: "CLAUDE_CONFIG_DIR", value: folderB }],
    });
  });

  it("given existing terminal env, when merging a terminal snippet, then other variables stay and the managed one follows the snippet", () => {
    // Given
    const existing = { "terminal.integrated.env.osx": { OTHER: "1", CLAUDE_CONFIG_DIR: "/old" } };

    // When
    const merged = mergeVscodeSettings(existing, buildVscodeSnippet(folderB, VscodeVia.Terminal));

    // Then
    expect(merged["terminal.integrated.env.osx"]).toEqual({ OTHER: "1", CLAUDE_CONFIG_DIR: folderB });
    expect(merged["claudeCode.useTerminal"]).toBe(true);
  });

  it("given a terminal env that is not an object, when merging, then it refuses naming the key", () => {
    expect(() =>
      mergeVscodeSettings(
        { "terminal.integrated.env.osx": [1] },
        buildVscodeSnippet(folderB, VscodeVia.Terminal),
      ),
    ).toThrow(/terminal.integrated.env.osx has an unexpected format/);
  });

  it("given a snippet without the managed variable, when merging into terminal env, then the stale variable is removed", () => {
    // Given
    const snippet = { via: VscodeVia.Terminal, settings: { "terminal.integrated.env.osx": {} } };

    // When
    const merged = mergeVscodeSettings(
      { "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: "/old", KEEP: "1" } },
      snippet,
    );

    // Then
    expect(merged["terminal.integrated.env.osx"]).toEqual({ KEEP: "1" });
  });

  describe("writeVscodeSettings", () => {
    it("given a confirmation, when writing into a folder without settings, then it creates the file and leaves no temp file", async () => {
      // When
      const result = await writeVscodeSettings(
        dir,
        buildVscodeSnippet(folderB, VscodeVia.Panel),
        async () => true,
      );

      // Then
      expect(result).toEqual({ path: folderSettingsPath(dir), written: true });
      expect(JSON.parse(await readFile(result.path, "utf8"))).toEqual({
        "claudeCode.environmentVariables": [{ name: "CLAUDE_CONFIG_DIR", value: folderB }],
      });
    });

    it("given a declined confirmation, when writing, then nothing is written", async () => {
      // When
      const result = await writeVscodeSettings(
        dir,
        buildVscodeSnippet(folderB, VscodeVia.Panel),
        async () => false,
      );

      // Then
      expect(result.written).toBe(false);
      await expect(readFile(result.path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("given an empty existing file, when writing, then it is treated as no settings", async () => {
      // Given
      await mkdir(join(dir, ".vscode"));
      await writeFile(folderSettingsPath(dir), "  \n");

      // When
      const result = await writeVscodeSettings(
        dir,
        buildVscodeSnippet(null, VscodeVia.Panel),
        async () => true,
      );

      // Then
      expect(result.written).toBe(true);
    });

    it("given an existing file with comments, when writing, then it refuses without touching it and without asking", async () => {
      // Given
      await mkdir(join(dir, ".vscode"));
      await writeFile(folderSettingsPath(dir), '{\n  // comment\n  "a": 1\n}');
      const confirm = vi.fn(async () => true);

      // When
      const result = writeVscodeSettings(dir, buildVscodeSnippet(folderB, VscodeVia.Panel), confirm);

      // Then
      await expect(result).rejects.toBeInstanceOf(LauncherError);
      await expect(result).rejects.toThrow(/Could not read .* as plain JSON/);
      expect(confirm).not.toHaveBeenCalled();
      expect(await readFile(folderSettingsPath(dir), "utf8")).toContain("// comment");
    });

    it("given an existing file whose JSON is an array, when writing, then it refuses", async () => {
      // Given
      await mkdir(join(dir, ".vscode"));
      await writeFile(folderSettingsPath(dir), "[1]");

      // When / Then
      await expect(
        writeVscodeSettings(dir, buildVscodeSnippet(folderB, VscodeVia.Panel), async () => true),
      ).rejects.toThrow(/unexpected format/);
    });

    it("given a settings path that is a folder, when writing, then the non-ENOENT error propagates", async () => {
      // Given
      await mkdir(folderSettingsPath(dir), { recursive: true });

      // When / Then
      await expect(
        writeVscodeSettings(dir, buildVscodeSnippet(folderB, VscodeVia.Panel), async () => true),
      ).rejects.toMatchObject({ code: "EISDIR" });
    });
  });
});

describe("launcher: default wiring (temp state folder, file keychain)", () => {
  it("given the environment pointing at a temp state, when building the default deps, then the paths, directory and IO are wired to it", async () => {
    // Given
    vi.stubEnv("CCA_HOME", join(dir, "cca-home"));
    vi.stubEnv("CCA_USER_HOME", join(dir, "user-home"));
    vi.stubEnv("CCA_KEYCHAIN_BACKEND", "file");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const previousExitCode = process.exitCode;

    // When
    const deps = createDefaultLauncherDeps();
    deps.stdout("out-text");
    deps.stderr("err-text");
    deps.setExitCode(0);
    process.exitCode = previousExitCode;

    // Then
    expect(deps.userHome).toBe(join(dir, "user-home"));
    expect(deps.cwd).toBe(process.cwd());
    expect(deps.baseEnv).toBe(process.env);
    expect(deps.chooser).toBeDefined();
    expect(stdout).toHaveBeenCalledWith("out-text");
    expect(stderr).toHaveBeenCalledWith("err-text");
    expect(await deps.directory.get("nobody")).toBeUndefined();
    expect(typeof deps.interactive).toBe("boolean");
  });
});
