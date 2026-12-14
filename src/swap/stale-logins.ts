import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { KeychainPort } from "../core/types.js";
import { SLOT_SERVICE } from "./constants.js";
import { folderCredentialService } from "./identity.js";
import { MEASURE_FOLDER } from "./measurement-login.js";
import { LOGIN_FOLDER_PREFIX } from "./vault-login.js";

/**
 * A login folder younger than this may belong to a login that is running right now (here or in another terminal),
 * so it is never swept. A login `cca` runs for an app is stopped long before this.
 */
export const STALE_LOGIN_MIN_AGE_MS = 60 * 60 * 1000;

export interface SweepDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly slotService?: string;
  /** Folders the registry points at (measurement logins in use): never swept. */
  readonly registeredFolders: readonly string[];
  readonly now: Date;
  readonly minAgeMs?: number;
}

/**
 * Deletes what a login that was cut short (a killed `cca`, a crash) left behind: `login-*` folders in the state
 * folder, and `measure/*` folders that no registry entry points at. Only real directories that cca made and that
 * are old enough; a symbolic link is never followed or deleted. Returns how many folders it removed.
 */
export async function sweepStaleLogins(deps: SweepDeps): Promise<number> {
  const minAge = deps.minAgeMs ?? STALE_LOGIN_MIN_AGE_MS;
  const registered = new Set(deps.registeredFolders.map((folder) => resolve(folder)));
  const candidates: string[] = [];
  for (const name of await readdir(deps.paths.home).catch(() => [])) {
    if (name.startsWith(LOGIN_FOLDER_PREFIX)) candidates.push(join(deps.paths.home, name));
  }
  const measureRoot = join(deps.paths.home, MEASURE_FOLDER);
  const rootInfo = await lstat(measureRoot).catch(() => null);
  if (rootInfo?.isDirectory() === true) {
    for (const name of await readdir(measureRoot).catch(() => [])) {
      const folder = join(measureRoot, name);
      if (!registered.has(resolve(folder))) candidates.push(folder);
    }
  }
  let removed = 0;
  for (const folder of candidates) {
    const info = await lstat(folder).catch(() => null);
    if (info === null || !info.isDirectory() || info.isSymbolicLink()) continue;
    if (deps.now.getTime() - info.mtimeMs < minAge) continue;
    const resolved = await realpath(folder).catch(() => folder);
    for (const candidate of new Set([folder, resolved])) {
      await deps.keychain
        .delete(folderCredentialService(deps.slotService ?? SLOT_SERVICE, candidate), deps.keychainAccount)
        .catch(() => undefined);
    }
    await rm(folder, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}
