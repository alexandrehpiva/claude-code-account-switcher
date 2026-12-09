import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import { withFileLock } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";

const JSON_INDENT = 2;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The user's `~/.claude/settings.json` (the default slot's). */
export function claudeSettingsFile(paths: CcaPaths): string {
  return join(paths.userHome, ".claude", "settings.json");
}

/**
 * Single lock for every read-modify-write of `settings.json` done by cca (`cca use`): it serializes writes
 * to the same `env` block. It lives in cca's folder, never in `~/.claude`.
 */
export function withSettingsLock<T>(paths: CcaPaths, work: () => Promise<T>): Promise<T> {
  return withFileLock(join(paths.home, "claude-settings"), work);
}

/** Reads `settings.json`. Missing = null. Invalid JSON or a non-object: refuses without writing. */
export async function readJsonObject(file: string): Promise<JsonObject | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UserFacingError(
      `The file ${file} is not valid JSON; I did not touch it. Fix the file and run the command again.`,
    );
  }
  if (!isObject(parsed))
    throw new UserFacingError(`The file ${file} is not a JSON object; I did not touch it.`);
  return parsed;
}

/** Writes via a temporary file + rename, keeping the original file's mode (or 0600 if new). */
export async function writeJsonAtomic(file: string, value: JsonObject, mode: number): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.cca-${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, JSON_INDENT)}\n`, { mode });
  await chmod(temp, mode);
  await rename(temp, file);
}

export async function fileMode(file: string): Promise<number> {
  try {
    return (await stat(file)).mode & 0o777;
  } catch {
    return FILE_MODE;
  }
}

/** Copy of `settings.json` at `<cca>/backups/claude-settings.json.<timestamp>` (0600). */
export async function backupSettings(paths: CcaPaths, now: Date): Promise<string> {
  const dir = join(paths.home, "backups");
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  const stamp = now.toISOString().replaceAll(":", "-");
  const file = join(dir, `claude-settings.json.${stamp}`);
  await copyFile(claudeSettingsFile(paths), file);
  await chmod(file, FILE_MODE);
  return file;
}
