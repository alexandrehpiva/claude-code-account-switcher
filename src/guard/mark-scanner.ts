import { open } from "node:fs/promises";
import type { StaticMark } from "./constants.js";

const CHUNK_BYTES = 8 * 1024 * 1024;

export interface ScanResult {
  readonly found: readonly StaticMark[];
  readonly missing: readonly StaticMark[];
}

/**
 * Searches for literal marks in the file's bytes, in chunks (the binary exceeds 400 MB; it never goes whole into
 * memory). Between chunks the longest mark minus one byte is carried over, to find a mark cut at the boundary. Stops once all are found.
 */
export async function scanBinaryForMarks(file: string, marks: readonly StaticMark[]): Promise<ScanResult> {
  const needles = marks.map((mark) => ({ mark, bytes: Buffer.from(mark.literal, "utf8") }));
  const pending = new Set(needles);
  const found: StaticMark[] = [];
  const overlap = Math.max(0, ...needles.map((needle) => needle.bytes.length - 1));
  const handle = await open(file, "r");
  try {
    const buffer = Buffer.alloc(CHUNK_BYTES + overlap);
    let carried = 0;
    while (pending.size > 0) {
      const { bytesRead } = await handle.read(buffer, carried, CHUNK_BYTES, null);
      if (bytesRead === 0) break;
      const window = buffer.subarray(0, carried + bytesRead);
      for (const needle of [...pending]) {
        if (window.includes(needle.bytes)) {
          pending.delete(needle);
          found.push(needle.mark);
        }
      }
      carried = Math.min(overlap, window.length);
      window.copy(buffer, 0, window.length - carried);
    }
  } finally {
    await handle.close();
  }
  return { found, missing: needles.filter((needle) => pending.has(needle)).map((needle) => needle.mark) };
}
