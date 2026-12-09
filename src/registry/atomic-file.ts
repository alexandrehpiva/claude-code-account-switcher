import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { UserFacingError } from "./user-error.js";

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 25;
const LOCK_TIMEOUT_MS = 3_000;

/** Reads and parses a JSON file; returns undefined when the file does not exist. Broken JSON throws SyntaxError. */
export async function readJsonIfExists(file: string): Promise<unknown | undefined> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  return JSON.parse(text);
}

/** Atomic write: temporary file in the same directory (0600) and rename over the target. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
    await rename(temporary, file);
    await chmod(file, PRIVATE_FILE_MODE);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Simple exclusive lock (a `<target>.lock` file created with `wx`) for read-modify-write without clobbering another `cca`.
 * A lock older than LOCK_STALE_MS is considered to belong to a dead process and is taken over.
 */
export async function withFileLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lockFile = `${file}.lock`;
  await mkdir(dirname(lockFile), { recursive: true, mode: PRIVATE_DIR_MODE });
  const startedAt = Date.now();
  for (;;) {
    try {
      const handle = await open(lockFile, "wx", PRIVATE_FILE_MODE);
      await handle.close();
      break;
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      if (await isStale(lockFile)) {
        await rm(lockFile, { force: true });
        continue;
      }
      if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
        throw new UserFacingError("Another cca is writing this file right now. Try again in a moment.");
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS));
    }
  }
  try {
    return await work();
  } finally {
    await rm(lockFile, { force: true });
  }
}

async function isStale(lockFile: string): Promise<boolean> {
  try {
    const info = await stat(lockFile);
    return Date.now() - info.mtimeMs > LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export function isNotFound(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}
