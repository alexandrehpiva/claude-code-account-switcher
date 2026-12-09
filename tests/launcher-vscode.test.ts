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

describe("trecho do VS Code", () => {
  it("dado conta B no modo painel, quando monta, então é claudeCode.environmentVariables com CLAUDE_CONFIG_DIR", () => {
    const snippet = buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel);

    expect(JSON.parse(renderVscodeSnippet(snippet))).toEqual({
      "claudeCode.environmentVariables": [{ name: "CLAUDE_CONFIG_DIR", value: CONFIG_DIR }],
    });
  });

  it("dado slot padrão no modo painel, quando monta, então a lista é vazia (sem a variável)", () => {
    const snippet = buildVscodeSnippet(null, VscodeVia.Panel);

    expect(snippet.settings).toEqual({ "claudeCode.environmentVariables": [] });
  });

  it("dado conta B no modo terminal, quando monta, então usa useTerminal e o ambiente do terminal; slot padrão remove a variável com null", () => {
    expect(buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal).settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: CONFIG_DIR },
    });
    expect(buildVscodeSnippet(null, VscodeVia.Terminal).settings).toEqual({
      "claudeCode.useTerminal": true,
      "terminal.integrated.env.osx": { CLAUDE_CONFIG_DIR: null },
    });
  });

  it("dado qualquer modo, quando lista as notas, então avisa da recarga da janela e o modo painel avisa do escopo machine", () => {
    expect(vscodeNotes(VscodeVia.Terminal).join(" ")).toMatch(/recarregar a janela/);
    expect(vscodeNotes(VscodeVia.Panel).join(" ")).toMatch(/escopo 'machine'/);
  });
});

describe("mesclagem de settings", () => {
  it("dado settings com outras chaves e outra variável, quando mescla no modo painel, então preserva o resto e troca só CLAUDE_CONFIG_DIR", () => {
    const existing = {
      "editor.fontSize": 14,
      "claudeCode.environmentVariables": [
        { name: "OUTRA", value: "1" },
        { name: "CLAUDE_CONFIG_DIR", value: "/antiga" },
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

  it("dado ambiente de terminal existente, quando mescla no modo terminal, então preserva as outras variáveis", () => {
    const merged = mergeVscodeSettings(
      { "terminal.integrated.env.osx": { FOO: "bar" } },
      buildVscodeSnippet(CONFIG_DIR, VscodeVia.Terminal),
    );

    expect(merged["terminal.integrated.env.osx"]).toEqual({ FOO: "bar", CLAUDE_CONFIG_DIR: CONFIG_DIR });
  });

  it("dado formato inesperado, quando mescla, então recusa em vez de sobrescrever", () => {
    expect(() =>
      mergeVscodeSettings(
        { "claudeCode.environmentVariables": "texto" },
        buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel),
      ),
    ).toThrow(/formato inesperado/);
  });
});

describe("gravação em .vscode/settings.json", () => {
  let folder: string;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "cca-vscode-"));
  });
  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  const snippet = buildVscodeSnippet(CONFIG_DIR, VscodeVia.Panel);

  it("dado confirmação negada, quando grava, então nenhum arquivo é criado", async () => {
    const result = await writeVscodeSettings(folder, snippet, async () => false);

    expect(result.written).toBe(false);
    await expect(readdir(folder)).resolves.toEqual([]);
  });

  it("dado confirmação aceita e pasta sem .vscode, quando grava, então cria o arquivo só com o trecho e sem temporários", async () => {
    const result = await writeVscodeSettings(folder, snippet, async () => true);

    expect(result.written).toBe(true);
    const saved = JSON.parse(await readFile(folderSettingsPath(folder), "utf8"));
    expect(saved).toEqual(snippet.settings);
    await expect(readdir(join(folder, ".vscode"))).resolves.toEqual(["settings.json"]);
  });

  it("dado settings existente, quando grava, então preserva as outras chaves", async () => {
    await mkdir(join(folder, ".vscode"));
    await writeFile(folderSettingsPath(folder), JSON.stringify({ "editor.tabSize": 2 }));

    await writeVscodeSettings(folder, snippet, async () => true);

    const saved = JSON.parse(await readFile(folderSettingsPath(folder), "utf8"));
    expect(saved["editor.tabSize"]).toBe(2);
    expect(saved["claudeCode.environmentVariables"]).toHaveLength(1);
  });

  it("dado settings com comentário (JSONC), quando grava, então recusa sem alterar o arquivo nem perguntar", async () => {
    const original = '{\n  // comentário\n  "editor.tabSize": 2\n}\n';
    await mkdir(join(folder, ".vscode"));
    await writeFile(folderSettingsPath(folder), original);
    let asked = false;

    await expect(
      writeVscodeSettings(folder, snippet, async () => {
        asked = true;
        return true;
      }),
    ).rejects.toThrow(/JSON puro/);

    expect(asked).toBe(false);
    expect(await readFile(folderSettingsPath(folder), "utf8")).toBe(original);
  });
});
