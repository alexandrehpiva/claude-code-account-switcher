import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Platform, type PlatformName } from "../core/platform.js";
import {
  CONFIG_DIR_ENV,
  VSCODE_ENV_VARIABLES_KEY,
  VSCODE_SETTINGS_RELATIVE_PATH,
  VSCODE_TERMINAL_ENV_KEY,
  VSCODE_TERMINAL_ENV_KEY_LINUX,
  VSCODE_USE_TERMINAL_KEY,
  VscodeVia,
} from "./constants.js";
import { LauncherError } from "./errors.js";
import type { ConfirmPrompt } from "./ports.js";

/** Variables that cca manages in the settings (CLAUDE_CONFIG_DIR): switching accounts removes the ones that no longer apply. */
const MANAGED_ENV_NAMES: readonly string[] = [CONFIG_DIR_ENV];

export type SettingsObject = Record<string, unknown>;

/** The VS Code setting that holds the integrated terminal's environment on this platform. */
export function terminalEnvKeyFor(platform: PlatformName): string {
  return platform === Platform.Linux ? VSCODE_TERMINAL_ENV_KEY_LINUX : VSCODE_TERMINAL_ENV_KEY;
}

export interface VscodeSnippet {
  readonly via: VscodeVia;
  /** The terminal environment key of the platform. Absent = the macOS one. */
  readonly terminalEnvKey?: string;
  /** settings.json keys to merge into the working folder. No secret: only the account folder path. */
  readonly settings: SettingsObject;
}

/**
 * Configuration snippet per working folder.
 * - panel: `claudeCode.environmentVariables` (list of {name, value}); default slot = empty list (no variable).
 * - terminal: Claude Code runs in the integrated terminal, which inherits `terminal.integrated.env.osx` (`.linux` on Linux and WSL2);
 *   default slot = `null` (VS Code removes the variable from the terminal).
 */
export function buildVscodeSnippet(
  configDir: string | null,
  via: VscodeVia,
  platform: PlatformName = Platform.Macos,
): VscodeSnippet {
  if (via === VscodeVia.Panel) {
    const variables = configDir === null ? [] : [{ name: CONFIG_DIR_ENV, value: configDir }];
    return { via, settings: { [VSCODE_ENV_VARIABLES_KEY]: variables } };
  }
  const terminalEnvKey = terminalEnvKeyFor(platform);
  return {
    via,
    terminalEnvKey,
    settings: {
      [VSCODE_USE_TERMINAL_KEY]: true,
      [terminalEnvKey]: { [CONFIG_DIR_ENV]: configDir },
    },
  };
}

export function renderVscodeSnippet(snippet: VscodeSnippet): string {
  return `${JSON.stringify(snippet.settings, null, 2)}\n`;
}

/** Notes that accompany the snippet. Based on the package.json of extension version 2.1.337. */
export function vscodeNotes(via: VscodeVia, platform: PlatformName = Platform.Macos): string[] {
  const notes = [
    "The extension only follows the change after the window is reloaded (Developer: Reload Window), not the whole app. Conversations that are already open stay on the old account.",
  ];
  if (via === VscodeVia.Panel) {
    notes.push(
      "Note: in the package.json of extension version 2.1.337 this setting has 'machine' scope. According to documented VS Code behavior (not tested here), a 'machine'-scoped setting only applies in the user settings, and VS Code ignores it in the folder's .vscode/settings.json. If it is ignored, use --via terminal.",
    );
  } else {
    notes.push(
      `Terminal mode opens Claude Code in the integrated terminal (claudeCode.useTerminal) and the account comes from the folder's terminal environment. VS Code behavior not tested here. The setting is terminal.integrated.env.${platform === Platform.Linux ? "linux" : "osx"}.`,
    );
  }
  return notes;
}

function asRecord(value: unknown, what: string): SettingsObject {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return { ...(value as SettingsObject) };
  }
  throw new LauncherError(
    `${what} has an unexpected format; nothing was written, so no configuration is lost.`,
  );
}

/** Merges the snippet into the existing settings, touching only the snippet's keys (and only CLAUDE_CONFIG_DIR inside them). */
export function mergeVscodeSettings(existing: SettingsObject, snippet: VscodeSnippet): SettingsObject {
  const merged: SettingsObject = { ...existing };
  if (snippet.via === VscodeVia.Panel) {
    const current = existing[VSCODE_ENV_VARIABLES_KEY];
    if (current !== undefined && !Array.isArray(current)) {
      throw new LauncherError(`${VSCODE_ENV_VARIABLES_KEY} has an unexpected format; nothing was written.`);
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
  const envKey = snippet.terminalEnvKey ?? VSCODE_TERMINAL_ENV_KEY;
  const terminalEnv = asRecord(existing[envKey] ?? {}, envKey);
  const incomingEnv = asRecord(snippet.settings[envKey], envKey);
  for (const name of MANAGED_ENV_NAMES) {
    if (!(name in incomingEnv)) delete terminalEnv[name];
  }
  merged[envKey] = { ...terminalEnv, ...incomingEnv };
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
      `Could not read ${path} as plain JSON (comments or a trailing comma?). Nothing was written; paste the snippet by hand.`,
    );
  }
}

export interface WriteResult {
  readonly path: string;
  readonly written: boolean;
}

/** Writes the snippet to <folder>/.vscode/settings.json after the user confirms; atomic write (temporary file + rename). */
export async function writeVscodeSettings(
  folder: string,
  snippet: VscodeSnippet,
  confirm: ConfirmPrompt,
): Promise<WriteResult> {
  const path = folderSettingsPath(folder);
  const merged = mergeVscodeSettings(await readExistingSettings(path), snippet);
  const accepted = await confirm(
    `Write to ${path}? The file is rewritten as JSON (formatting may change); the other keys stay as they are.`,
  );
  if (!accepted) return { path, written: false };
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.cca-${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  await rename(temporary, path);
  return { path, written: true };
}
