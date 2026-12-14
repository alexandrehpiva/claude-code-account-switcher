import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildVscodeSnippet,
  folderSettingsPath,
  mergeVscodeSettings,
  renderVscodeSnippet,
  VscodeVia,
  vscodeNotes,
  writeVscodeSettings,
} from "../src/launcher/index.js";

const CONFIG_DIR = "/fake-home/.claude-accounts/claude-work-b";

describe("VS Code snippet", () => {
  it("given account B in panel mode, when it builds, then it is claudeCode.environmentVariables with CLAUDE_CONFIG_DIR", () => {
    const snippet = buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel);

    expect(JSON.parse(renderVscodeSnippet(snippet))).toEqual({
      "claudeCode.environmentVariables": [{ name: "CLAUDE_CONFIG_DIR", value: CONFIG_DIR }],
    });
  });

  it("given the default slot in panel mode, when it builds, then the list is empty (no variable)", () => {
    const snippet = buildVscodeSnippet(null, VscodeVia.Panel);

    expect(snippet.settings).toEqual({ "claudeCode.environmentVariables": [] });
  });

  it("given account B in terminal mode, when it builds, then it uses useTerminal and the terminal environment; the default slot removes the variable with null", () => {
    expect(buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal).settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });
    expect(buildVscodeSnippet(null, VscodeVia.Terminal).settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: null },
    });
  });

  it("given any mode, when it lists the notes, then it warns about the window reload and panel mode warns about the machine scope", () => {
    expect(vscodeNotes(VscodeVia.Terminal).join(" ")).toMatch(/window is reloaded/);
    expect(vscodeNotes(VscodeVia.Panel).join(" ")).toMatch(/'machine' scope/);
  });
});

describe("VS Code snippet on Linux and WSL2", () => {
  it("given account B in terminal mode on Linux, when it builds, then the key is terminal.integrated.env.linux and the notes say so", () => {
    const snippet = buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal, "linux");

    expect(snippet.settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.linux": { CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });
    expect(vscodeNotes(VscodeVia.Terminal, "linux").join(" ")).toContain("terminal.integrated.env.linux");
    expect(vscodeNotes(VscodeVia.Terminal).join(" ")).toContain("terminal.integrated.env.osx");
  });

  it("given existing Linux terminal settings, when it merges, then it keeps the other variables and the macOS key is untouched", () => {
    const merged = mergeVscodeSettings(
      { "terminal.integrated.env.linux": { FOO: "bar" }, "terminal.integrated.env.osx": { KEEP: "1" } },
      buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal, "linux"),
    );

    expect(merged["terminal.integrated.env.linux"]).toEqual({ FOO: "bar", CLAUDE_CONFIG_DIR: CONFIG_DIR });
    expect(merged["terminal.integrated.env.osx"]).toEqual({ KEEP: "1" });
  });

  it("given the default slot in terminal mode on Linux, when it merges, then the variable is removed from the Linux key", () => {
    const merged = mergeVscodeSettings(
      { "terminal.integrated.env.linux": { CLAUDE_CONFIG_DIR: "/old", KEEP: "1" } },
      buildVscodeSnippet(null, VscodeVia.Terminal, "linux"),
    );

    expect(merged["terminal.integrated.env.linux"]).toEqual({ KEEP: "1", CLAUDE_CONFIG_DIR: null });
  });
});

describe("settings merge", () => {
  it("given settings with other keys and another variable, when it merges in panel mode, then it preserves the rest and replaces only CLAUDE_CONFIG_DIR", () => {
    const existing = {
      "editor.fontSize": 14,
      "claudeCode.environmentVariables": [
        { name: "OUTRA", value: "1" },
        { name: "CLAUDE_CONFIG_DIR", value: "/old" },
      ],
    };

    const merged = mergeVscodeSettings(existing, buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel));

    expect(merged).toEqual({
      "editor.fontSize": 14,
      "claudeCode.environmentVariables": [
        { name: "OUTRA", value: "1" },
        { name: "CLAUDE_CONFIG_DIR", value: CONFIG_DIR },
      ],
    });
    expect(existing["claudeCode.environmentVariables"]).toHaveLength(2);
  });

  it("given an existing terminal environment, when it merges in terminal mode, then it preserves the other variables", () => {
    const merged = mergeVscodeSettings(
      { "terminal.integrated.env.osx": { FOO: "bar" } },
      buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal),
    );

    expect(merged["terminal.integrated.env.osx"]).toEqual({ FOO: "bar", CLAUDE_CONFIG_DIR: CONFIG_DIR });
  });

  it("given an unexpected format, when it merges, then it refuses instead of overwriting", () => {
    expect(() =>
      mergeVscodeSettings(
        { "claudeCode.environmentVariables": "text" },
        buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel),
      ),
    ).toThrow(/unexpected format/);
  });
});

describe("writing to .vscode/settings.json", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "cca-vscode-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const snippet = buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel);

  it("given a declined confirmation, when it writes, then no file is created", async () => {
    const result = await writeVscodeSettings(folder, snippet, async () => false);

    expect(result.written).toBe(false);
    await expect(readdir(folder)).resolves.toEqual([]);
  });

  it("given an accepted confirmation and a folder without .vscode, when it writes, then it creates the file with only the snippet and no temporary files", async () => {
    const result = await writeVscodeSettings(folder, snippet, async () => true);

    expect(result.written).toBe(true);
    const saved = JSON.parse(await readFile(folderSettingsPath(folder), "utf8"));
    expect(saved).toEqual(snippet.settings);
    await expect(readdir(join(folder, ".vscode"))).resolves.toEqual(["settings.json"]);
  });

  it("given existing settings, when it writes, then it preserves the other keys", async () => {
    await mkdir(join(folder, ".vscode"));
    await writeFile(folderSettingsPath(folder), JSON.stringify({ "editor.tabSize": 2 }));

    await writeVscodeSettings(folder, snippet, async () => true);

    const saved = JSON.parse(await readFile(folderSettingsPath(folder), "utf8"));
    expect(saved["editor.tabSize"]).toBe(2);
    expect(saved["claudeCode.environmentVariables"]).toHaveLength(1);
  });

  it("given settings with a comment (JSONC), when it writes, then it refuses without changing the file or asking", async () => {
    const original = '{\n  // comment\n  "editor.tabSize": 2\n}\n';
    await mkdir(join(folder, ".vscode"));
    await writeFile(folderSettingsPath(folder), original);
    let asked = false;

    await expect(
      writeVscodeSettings(folder, snippet, async () => {
        asked = true;
        return true;
      }),
    ).rejects.toThrow(/plain JSON/);

    expect(asked).toBe(false);
    expect(await readFile(folderSettingsPath(folder), "utf8")).toBe(original);
  });
});
