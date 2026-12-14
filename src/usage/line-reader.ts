import { createReadStream } from "node:fs";
import { MAX_LINE_BYTES, READ_CHUNK_BYTES } from "./constants.js";

const NEWLINE = 0x0a;

export interface ReadResult {
  /** Offset right after the last complete line: where the next read starts. A last line without a newline waits. */
  readonly endOffset: number;
  /** Complete lines over the size limit, skipped. */
  readonly oversizedLines: number;
}

/**
 * Streams the complete lines of a file from `fromOffset`, in chunks, never holding more than one line (up to the
 * limit) in memory. `onLine` runs for each line without its newline; a line over the limit is skipped, not
 * delivered. Byte offsets are exact, so a later call can continue where this one stopped.
 */
export async function readCompleteLines(
  file: string,
  fromOffset: number,
  onLine: (line: Buffer) => void,
  maxLineBytes: number = MAX_LINE_BYTES,
): Promise<ReadResult> {
  const stream = createReadStream(file, { start: fromOffset, highWaterMark: READ_CHUNK_BYTES });
  let consumed = fromOffset;
  let pending: Buffer[] = [];
  let lineBytes = 0;
  let discarding = false;
  let oversizedLines = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(NEWLINE, start);
      const end = newline === -1 ? chunk.length : newline;
      const piece = chunk.subarray(start, end);
      lineBytes += piece.length;
      if (!discarding) {
        pending.push(piece);
        if (lineBytes > maxLineBytes) {
          pending = [];
          discarding = true;
        }
      }
      if (newline === -1) break;
      if (discarding) {
        oversizedLines += 1;
      } else {
        onLine(pending.length === 1 ? (pending[0] ?? Buffer.alloc(0)) : Buffer.concat(pending));
      }
      pending = [];
      consumed += lineBytes + 1;
      lineBytes = 0;
      discarding = false;
      start = newline + 1;
    }
  }
  return { endOffset: consumed, oversizedLines };
}
