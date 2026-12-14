import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, AccountRecord } from "../core/types.js";
import { PROJECTS_DIR, RECORD_EXTENSION, SUBAGENTS_DIR } from "./constants.js";

/** A folder of session files and the account that owns it (null = the default login: the account depends on the time). */
export interface UsageRoot {
  readonly dir: string;
  readonly accountId: AccountId | null;
}

export interface SessionFile {
  readonly path: string;
  readonly accountId: AccountId | null;
}

/**
 * Where Claude Code keeps the session records: the default config folders and the folder of each registered account
 * that has its own. A folder reached twice (a registered folder that is the default one) counts once, as the default.
 */
export function discoverRoots(paths: CcaPaths, accounts: readonly AccountRecord[]): UsageRoot[] {
  const roots: UsageRoot[] = [
    { dir: resolve(paths.userHome, ".claude", PROJECTS_DIR), accountId: null },
    { dir: resolve(paths.userHome, ".config", "claude", PROJECTS_DIR), accountId: null },
  ];
  for (const account of accounts) {
    if (account.configDir === null) continue;
    const dir = resolve(account.configDir, PROJECTS_DIR);
    if (roots.some((root) => root.dir === dir)) continue;
    roots.push({ dir, accountId: account.id });
  }
  return roots;
}

async function walk(dir: string, found: string[]): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, found);
    else if (entry.isFile() && entry.name.endsWith(RECORD_EXTENSION)) found.push(path);
  }
}

function isSubagentFile(path: string): boolean {
  return path.includes(`${sep}${SUBAGENTS_DIR}${sep}`);
}

/**
 * Every session file under the roots (symbolic links are not followed). Files of the main sessions come before the
 * subagent files, so a subagent can borrow the account its session already named.
 */
export async function listSessionFiles(roots: readonly UsageRoot[]): Promise<SessionFile[]> {
  const files: SessionFile[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    const found: string[] = [];
    await walk(root.dir, found);
    for (const path of found) {
      if (seen.has(path)) continue;
      seen.add(path);
      files.push({ path, accountId: root.accountId });
    }
  }
  return files.sort((a, b) => {
    const order = Number(isSubagentFile(a.path)) - Number(isSubagentFile(b.path));
    return order !== 0 ? order : a.path.localeCompare(b.path);
  });
}
