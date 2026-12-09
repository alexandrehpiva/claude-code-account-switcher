import { open, stat } from "node:fs/promises";

/** The log of the scheduled run (`auto.log`) is trimmed once it grows past this many bytes. */
export const LOG_MAX_BYTES = 2 * 1024 * 1024;
/** What a trim keeps: the newest bytes of the log (about a day of runs). */
export const LOG_KEEP_BYTES = 256 * 1024;

/**
 * Keeps a launchd redirect log bounded. launchd holds the file open in append mode and never rotates it, so the
 * scheduled run trims it in place: over `maxBytes`, only the newest `keepBytes` stay (cut at a line start).
 * Returns true when it trimmed. A missing file is fine; any other error is swallowed because a log that cannot be
 * trimmed must never stop a swap.
 */
export async function trimLogFile(
  file: string,
  maxBytes: number = LOG_MAX_BYTES,
  keepBytes: number = LOG_KEEP_BYTES,
): Promise<boolean> {
  try {
    const { size } = await stat(file);
    if (size <= maxBytes) return false;
    const handle = await open(file, "r+");
    try {
      const length = Math.min(keepBytes, size);
      const tail = Buffer.alloc(length);
      await handle.read(tail, 0, length, size - length);
      const text = tail.toString("utf8");
      const firstLine = text.indexOf("\n");
      const kept = firstLine === -1 ? text : text.slice(firstLine + 1);
      await handle.truncate(0);
      await handle.write(kept, 0);
    } finally {
      await handle.close();
    }
    return true;
  } catch {
    return false;
  }
}
