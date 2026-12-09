import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CONFIG_DIR_ENV,
  VSCODE_ENV_VARIABLES_KEY,
  VSCODE_SETTINGS_RELATIVE_PATH,
  VSCODE_TERMINAL_ENV_KEY,
  VSCODE_USE_TERMINAL_KEY,
  VscodeVia,
} from "./constants.js";
import { LauncherError } from "./errors.js";
import type { ConfirmPrompt } from "./ports.js";

/** Variáveis que o cca gerencia nas settings (CLAUDE_CONFIG_DIR): trocar de conta remove as que não valem mais. */
const MANAGED_ENV_NAMES: readonly string[] = [CONFIG_DIR_ENV];

export type SettingsObject = Record<string, unknown>;

export interface VscodeSnippet {
  readonly via: VscodeVia;
  /** Chaves de settings.json a mesclar na pasta de trabalho. Sem segredo: só o caminho da pasta da conta. */
  readonly settings: SettingsObject;
}

/**
 * Trecho de configuração por pasta de trabalho.
 * - panel: `claudeCode.environmentVariables` (lista de {name, value}); slot padrão = lista vazia (sem a variável).
 * - terminal: o Claude Code roda no terminal integrado, que herda `terminal.integrated.env.osx`;
 *   slot padrão = `null` (VS Code remove a variável do terminal).
 */
export function buildVscodeSnippet(configDir: string | null, via: VscodeVia): VscodeSnippet {
  if (via === VscodeVia.Panel) {
    const variables = configDir === null ? [] : [{ name: CONFIG_DIR_ENV, value: configDir }];
    return { via, settings: { [VSCODE_ENV_VARIABLES_KEY]: variables } };
  }
  return {
    via,
    settings: {
      [VSCODE_USE_TERMINAL_KEY]: true,
      [VSCODE_TERMINAL_ENV_KEY]: { [CONFIG_DIR_ENV]: configDir },
    },
  };
}

export function renderVscodeSnippet(snippet: VscodeSnippet): string {
  return `${JSON.stringify(snippet.settings, null, 2)}\n`;
}

/** Avisos em português que acompanham o trecho. Fatos de origem: E07/E20 e o package.json da extensão 2.1.337. */
export function vscodeNotes(via: VscodeVia): string[] {
  const notes = [
    "A extensão só segue a mudança depois de recarregar a janela (Developer: Reload Window), não o aplicativo. Conversas já abertas continuam na conta antiga.",
  ];
  if (via === VscodeVia.Panel) {
    notes.push(
      "Atenção: no package.json da extensão 2.1.337 esta setting tem escopo 'machine'. Pelo comportamento documentado do VS Code (não testado aqui), configuração de escopo 'machine' vale só nas settings de usuário, e o VS Code ignora no .vscode/settings.json da pasta. Se ignorar, use --via terminal.",
    );
  } else {
    notes.push(
      "O modo terminal abre o Claude Code no terminal integrado (claudeCode.useTerminal) e a conta vem do ambiente do terminal da pasta. Comportamento no VS Code não testado aqui. Só macOS (terminal.integrated.env.osx).",
    );
  }
  return notes;
}

function asRecord(value: unknown, what: string): SettingsObject {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as SettingsObject) };
  }
  throw new LauncherError(`${what} tem formato inesperado; não gravo para não perder configuração.`);
}

/** Mescla o trecho nas settings existentes, tocando só nas chaves do trecho (e só em CLAUDE_CONFIG_DIR dentro delas). */
export function mergeVscodeSettings(existing: SettingsObject, snippet: VscodeSnippet): SettingsObject {
  const merged: SettingsObject = { ...existing };
  if (snippet.via === VscodeVia.Panel) {
    const current = existing[VSCODE_ENV_VARIABLES_KEY];
    if (current !== undefined && !Array.isArray(current)) {
      throw new LauncherError(`${VSCODE_ENV_VARIABLES_KEY} tem formato inesperado; não gravo.`);
    }
    const kept = (current ?? []).filter((entry: unknown) => {
      return !(
        typeof entry === "object" &&
        entry !== null &&
        MANAGED_ENV_NAMES.includes(String((entry as { name?: unknown }).name))
      );
    });
    const incoming = snippet.settings[VSCODE_ENV_VARIABLES_KEY];
    merged[VSCODE_ENV_VARIABLES_KEY] = [...kept, ...(Array.isArray(incoming) ? incoming : [])];
    return merged;
  }
  merged[VSCODE_USE_TERMINAL_KEY] = true;
  const terminalEnv = asRecord(existing[VSCODE_TERMINAL_ENV_KEY] ?? {}, VSCODE_TERMINAL_ENV_KEY);
  const incomingEnv = asRecord(snippet.settings[VSCODE_TERMINAL_ENV_KEY], VSCODE_TERMINAL_ENV_KEY);
  for (const name of MANAGED_ENV_NAMES) {
    if (!(name in incomingEnv)) delete terminalEnv[name];
  }
  merged[VSCODE_TERMINAL_ENV_KEY] = { ...terminalEnv, ...incomingEnv };
  return merged;
}

export function folderSettingsPath(folder: string): string {
  return join(folder, ...VSCODE_SETTINGS_RELATIVE_PATH);
}

async function readExistingSettings(path: string): Promise<SettingsObject> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  if (text.trim() === "") return {};
  try {
    return asRecord(JSON.parse(text), path);
  } catch (error) {
    if (error instanceof LauncherError) throw error;
    throw new LauncherError(
      `Não consegui ler ${path} como JSON puro (comentários ou vírgula sobrando?). Não gravo; cole o trecho à mão.`,
    );
  }
}

export interface WriteResult {
  readonly path: string;
  readonly written: boolean;
}

/** Grava o trecho em <pasta>/.vscode/settings.json depois da confirmação do dono; escrita atômica (temporário + rename). */
export async function writeVscodeSettings(
  folder: string,
  snippet: VscodeSnippet,
  confirm: ConfirmPrompt,
): Promise<WriteResult> {
  const path = folderSettingsPath(folder);
  const merged = mergeVscodeSettings(await readExistingSettings(path), snippet);
  const accepted = await confirm(
    `Gravar em ${path}? O arquivo é reescrito como JSON (formatação pode mudar); as demais chaves ficam como estão.`,
  );
  if (!accepted) return { path, written: false };
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.cca-${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return { path, written: true };
}
