import { open } from "node:fs/promises";
import type { StaticMark } from "./constants.js";

const CHUNK_BYTES = 8 * 1024 * 1024;

export interface ScanResult {
  readonly found: readonly StaticMark[];
  readonly missing: readonly StaticMark[];
}

/**
 * Procura marcas literais nos bytes do arquivo, em blocos (o binário passa de 400 MB; nunca vai inteiro para a
 * memória). Entre blocos sobra a maior marca menos um byte, para achar marca cortada na fronteira. Para ao achar todas.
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
