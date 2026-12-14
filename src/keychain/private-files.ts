import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { KeychainError } from "./errors.js";

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIRECTORY_MODE = 0o700;
const GROUP_AND_OTHER_BITS = 0o077;

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}

/**
 * Makes sure `directory` exists as a real folder of this user with mode 0700. A symbolic link, a file, or a folder
 * that belongs to someone else is refused, so a vault is never created inside a place another account controls.
 */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new KeychainError(`${directory} is not a regular folder; refusing to keep secrets in it`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) {
    throw new KeychainError(`${directory} belongs to another user; refusing to keep secrets in it`);
  }
  if ((info.mode & GROUP_AND_OTHER_BITS) !== 0) {
    await chmod(directory, PRIVATE_DIRECTORY_MODE);
  }
}

/** Refuses to replace something that is not a plain file: `rename` would swap a symbolic link for a file, not follow it. */
export async function assertReplaceableFile(target: string): Promise<void> {
  try {
    const info = await lstat(target);
    if (info.isSymbolicLink()) {
      throw new KeychainError(
        `${target} is a symbolic link; refusing to replace it. Make it a regular file (0600) and try again`,
      );
    }
    if (!info.isFile()) {
      throw new KeychainError(`${target} is not a regular file; refusing to replace it`);
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

/**
 * Atomic write of a secret: a new temporary file in the same folder (`wx`, so an existing path is never followed or
 * reused, mode 0600), then `rename` over the target. The target itself is never opened for writing.
 */
export async function writePrivateFileAtomic(target: string, content: string): Promise<void> {
  const temporary = join(
    dirname(target),
    `.${basename(target)}.cca-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    const handle = await open(temporary, "wx", PRIVATE_FILE_MODE);
    try {
      await handle.writeFile(content, "utf8");
      await handle.chmod(PRIVATE_FILE_MODE);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
