import { open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";

/** Transcripts untouched for longer than this are not looked at: a session that stopped has just written its last record. */
const RECENT_MS = 10 * 60_000;
const TAIL_BYTES = 32 * 1024;
const MAX_FILES = 200;
const MAX_RECORDS_PER_FILE = 40;

/** A concrete sign, written by Claude Code in a session transcript, that a usage limit was hit. */
export interface LimitSignal {
  readonly sessionId: string;
  readonly transcriptPath: string;
  readonly cwd: string | null;
  /** When the record was written (ISO). */
  readonly at: string;
  /** Which window the limit was on, when the record says (`five_hour`, `seven_day`). */
  readonly window: string | null;
  /** When the limit lifts, when the record says (ISO). */
  readonly resetsAt: string | null;
}

async function tailOf(file: string): Promise<string | null> {
  try {
    const info = await stat(file);
    const length = Math.min(info.size, TAIL_BYTES);
    const handle = await open(file, "r");
    try {
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, info.size - length);
      return buffer.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function isoOf(epochSeconds: unknown): string | null {
  return typeof epochSeconds === "number" && Number.isFinite(epochSeconds)
    ? new Date(epochSeconds * 1000).toISOString()
    : null;
}

/** Reads one transcript line; it only counts when it is a limit record. Nothing but the fields below is kept. */
export function limitRecordOf(line: string): Omit<LimitSignal, "sessionId" | "transcriptPath"> | null {
  if (!line.includes("rate_limit") && !line.includes("usage limit")) return null;
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof record !== "object" || record === null) return null;
  const entry = record as Record<string, unknown>;
  const timestamp = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
  if (Number.isNaN(timestamp)) return null;
  const cwd = typeof entry.cwd === "string" ? entry.cwd : null;
  const info = entry.rate_limit_info;
  if (typeof info === "object" && info !== null) {
    const limit = info as Record<string, unknown>;
    if (limit.status !== "rejected") return null;
    return {
      cwd,
      at: new Date(timestamp).toISOString(),
      window: typeof limit.rateLimitType === "string" ? limit.rateLimitType : null,
      resetsAt: isoOf(limit.resetsAt),
    };
  }
  if (
    entry.isApiErrorMessage === true &&
    (entry.apiErrorType === "rate_limit_error" || entry.apiErrorStatus === 429)
  ) {
    return { cwd, at: new Date(timestamp).toISOString(), window: null, resetsAt: null };
  }
  return null;
}

/**
 * Looks at the end of the transcripts that changed in the last minutes for a limit record newer than `since`. Cheap
 * on purpose: a directory listing, a `stat` per file and a read of the last 32 KB of the few recent ones. Returns the
 * newest signal of each session. A folder that cannot be read is skipped.
 */
export async function scanTranscriptsForLimit(
  projectsDir: string,
  now: Date,
  since: Date,
): Promise<LimitSignal[]> {
  const recent: { file: string; mtime: number }[] = [];
  let folders: string[];
  try {
    folders = await readdir(projectsDir);
  } catch {
    return [];
  }
  for (const folder of folders) {
    let names: string[];
    try {
      names = await readdir(join(projectsDir, folder));
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const file = join(projectsDir, folder, name);
      try {
        const info = await stat(file);
        if (now.getTime() - info.mtimeMs <= RECENT_MS && info.mtimeMs >= since.getTime() - 1000) {
          recent.push({ file, mtime: info.mtimeMs });
        }
      } catch {
        // gone meanwhile
      }
    }
  }
  const signals: LimitSignal[] = [];
  for (const { file } of recent.sort((a, b) => b.mtime - a.mtime).slice(0, MAX_FILES)) {
    const tail = await tailOf(file);
    if (tail === null) continue;
    const lines = tail.split("\n").slice(-MAX_RECORDS_PER_FILE);
    let newest: Omit<LimitSignal, "sessionId" | "transcriptPath"> | null = null;
    for (const line of lines) {
      const found = limitRecordOf(line);
      if (found !== null && Date.parse(found.at) > since.getTime()) newest = found;
    }
    if (newest !== null)
      signals.push({ sessionId: basename(file, ".jsonl"), transcriptPath: file, ...newest });
  }
  return signals;
}
