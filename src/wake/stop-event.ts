/** What the wake registry keeps from the JSON that Claude Code gives its StopFailure hook. */
export interface StopEvent {
  readonly sessionId: string;
  readonly cwd: string | null;
  readonly transcriptPath: string | null;
  readonly errorType: string | null;
}

const MAX_RAW_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_ERROR_LENGTH = 64;
/** Session ids are UUIDs in practice; anything else with odd characters (or a leading dash, which could pass for an option) is not trusted as an identifier. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ERROR_PATTERN = /^[A-Za-z0-9_.:-]+$/;
/** Where an error kind may appear, in order of preference. The text of a message is never read. */
const ERROR_FIELDS = ["error_type", "errorType", "error", "reason", "matcher"] as const;

function text(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" || trimmed.length > maxLength || trimmed.includes("\0") ? null : trimmed;
}

function errorKindOf(record: Record<string, unknown>): string | null {
  for (const field of ERROR_FIELDS) {
    const value = record[field];
    const candidates =
      typeof value === "object" && value !== null
        ? [(value as Record<string, unknown>).type, (value as Record<string, unknown>).code]
        : [value];
    for (const candidate of candidates) {
      const kind = text(candidate, MAX_ERROR_LENGTH);
      if (kind !== null && ERROR_PATTERN.test(kind)) return kind;
    }
  }
  return null;
}

/**
 * Reads the event leniently: any field may be missing or of the wrong type, the JSON may be broken or empty. Without a
 * usable session id there is nothing to record (null). Only the four fields above are ever read: the rest of the
 * event (messages, tool output, anything that looks like conversation) is ignored.
 */
export function parseStopEvent(raw: string): StopEvent | null {
  if (raw.length === 0 || raw.length > MAX_RAW_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const sessionId = text(record.session_id ?? record.sessionId, 128);
  if (sessionId === null || !SESSION_ID_PATTERN.test(sessionId)) return null;
  return {
    sessionId,
    cwd: text(record.cwd, MAX_PATH_LENGTH),
    transcriptPath: text(record.transcript_path ?? record.transcriptPath, MAX_PATH_LENGTH),
    errorType: errorKindOf(record),
  };
}
