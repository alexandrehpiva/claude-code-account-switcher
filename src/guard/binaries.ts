import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "../auto/command-runner.js";
import { BinarySource, EXTENSION_BINARY_PARTS, EXTENSION_FOLDER_PREFIX } from "./constants.js";

export interface ClaudeBinary {
  /** Resolved path (no symbolic link). */
  readonly path: string;
  readonly version: string;
  readonly source: BinarySource;
}

export interface BinaryDiscoveryDeps {
  readonly commands: CommandRunner;
  /** Finds a program by name on the PATH; null = not found. */
  readonly resolveExecutable: (name: string) => Promise<string | null>;
  /** `~/.vscode/extensions` (injectable). */
  readonly extensionsDir: string;
  /** Every extensions folder to look in (Linux and WSL2 add `~/.vscode-server/extensions`). Default: `[extensionsDir]`. */
  readonly extensionsDirs?: readonly string[];
  readonly fileExists: (file: string) => Promise<boolean>;
  /** Default: `readdir`. Missing folder = empty list. */
  readonly listDirectory?: (directory: string) => Promise<readonly string[]>;
  /** Default: `realpath`. */
  readonly resolvePath?: (file: string) => Promise<string>;
}

const VERSION_CHARS = "0123456789.";

/** Version = text of digits and dots with at least one dot. Structured program output, not natural language. */
export function isVersionToken(token: string): boolean {
  return token.includes(".") && [...token].every((character) => VERSION_CHARS.includes(character));
}

/** `claude --version` imprime `2.1.332 (Claude Code)`: the version is the first word. */
export function parseClaudeVersionOutput(output: string): string | null {
  const first = output.trim().split(" ")[0] ?? "";
  return isVersionToken(first) ? first : null;
}

/** Extension folder: `anthropic.claude-code-<version>-<platform>`. */
export function parseExtensionFolder(name: string): string | null {
  if (!name.startsWith(EXTENSION_FOLDER_PREFIX)) return null;
  const rest = name.slice(EXTENSION_FOLDER_PREFIX.length);
  const version = rest.split("-")[0] ?? "";
  return isVersionToken(version) ? version : null;
}

/** Orders versions numerically (2.1.337 > 2.1.40). */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/**
 * Discovers the Claude Code binaries: the `claude` on the PATH (version from `claude --version`, NO network and NO LLM)
 * and the ones from the VS Code extension (version from the folder name). Two sources with the same version count once (the PATH one).
 */
export async function discoverBinaries(deps: BinaryDiscoveryDeps): Promise<readonly ClaudeBinary[]> {
  const found: ClaudeBinary[] = [];
  const resolvePath = deps.resolvePath ?? realpath;
  const onPath = await deps.resolveExecutable("claude");
  if (onPath !== null) {
    try {
      const version = parseClaudeVersionOutput(await deps.commands.run(onPath, ["--version"]));
      if (version !== null) {
        found.push({ path: await resolvePath(onPath), version, source: BinarySource.Path });
      }
    } catch {
      // the PATH claude did not answer: only the extension is left
    }
  }
  for (const extensionsDir of deps.extensionsDirs ?? [deps.extensionsDir]) {
    let folders: readonly string[] = [];
    try {
      folders = await (deps.listDirectory ?? ((directory: string) => readdir(directory)))(extensionsDir);
    } catch {
      folders = [];
    }
    for (const folder of [...folders].sort()) {
      const version = parseExtensionFolder(folder);
      if (version === null) continue;
      const candidate = join(extensionsDir, folder, ...EXTENSION_BINARY_PARTS);
      if (await deps.fileExists(candidate)) {
        found.push({ path: await resolvePath(candidate), version, source: BinarySource.Extension });
      }
    }
  }
  const byVersion = new Map<string, ClaudeBinary>();
  for (const binary of found) {
    if (!byVersion.has(binary.version)) byVersion.set(binary.version, binary);
  }
  return [...byVersion.values()].sort((a, b) => compareVersions(a.version, b.version));
}
