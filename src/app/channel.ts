import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import type { ClockPort } from "../core/types.js";
import { OUTPUT_VERSION } from "./protocol.js";

/** Longest line the app may send on standard input. A longer one is a malformed message, never truncated and used. */
export const MAX_INPUT_LINE_LENGTH = 16_384;

export type LineResult =
  | { readonly kind: "line"; readonly line: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "closed" };

/** Lines from the app (standard input), read one at a time with a deadline. */
export interface LineSource {
  next(timeoutMs: number): Promise<LineResult>;
  /** Throws away what arrived and was not read yet (an answer cannot exist before the question). */
  drain(): void;
  close(): void;
}

/** Reads lines from a stream. Lines that arrive while nobody waits are kept, in order, for the next `next`. */
export function lineSourceFrom(input: Readable): LineSource {
  const queue: string[] = [];
  let closed = false;
  let waiter: ((result: LineResult) => void) | null = null;
  const reader = createInterface({ input, terminal: false });
  const deliver = (result: LineResult): void => {
    const resolve = waiter;
    waiter = null;
    resolve?.(result);
  };
  reader.on("line", (line) => {
    if (waiter === null) queue.push(line);
    else deliver({ kind: "line", line });
  });
  reader.on("close", () => {
    closed = true;
    deliver({ kind: "closed" });
  });
  return {
    next(timeoutMs) {
      const queued = queue.shift();
      if (queued !== undefined) return Promise.resolve({ kind: "line", line: queued });
      if (closed) return Promise.resolve({ kind: "closed" });
      return new Promise<LineResult>((resolve) => {
        const timer = setTimeout(() => deliver({ kind: "timeout" }), timeoutMs);
        waiter = (result) => {
          clearTimeout(timer);
          resolve(result);
        };
      });
    },
    drain() {
      queue.length = 0;
    },
    close() {
      reader.close();
    },
  };
}

export type JsonObject = Readonly<Record<string, unknown>>;

/** One JSON object per line on stdout: the event stream of the app mode. */
export class EventStream {
  constructor(
    private readonly write: (line: string) => void,
    private readonly clock: ClockPort,
  ) {}

  /** `event` is the stable name; the line also carries `version` and `at`. Payload fields never override these. */
  emit(event: string, data: JsonObject = {}): void {
    this.write(
      JSON.stringify({ ...data, version: OUTPUT_VERSION, event, at: this.clock.now().toISOString() }),
    );
  }
}

/**
 * Characters that are not shown or that change how text is shown: the C0 and C1 controls, the line and paragraph
 * separators, zero width characters, the byte order mark and the bidirectional formatting characters (they can make a
 * sentence read differently from how it is written).
 */
export function isHidden(code: number): boolean {
  return (
    code < 32 ||
    (code >= 127 && code <= 159) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff
  );
}

/** Text safe to show in a window: nothing invisible or direction-changing, no longer than `max`. Anything else is the caller's to trust. */
export function plainText(value: string, max = 200): string {
  let text = "";
  for (const char of value) {
    if (!isHidden(char.codePointAt(0) ?? 0)) text += char;
  }
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}
