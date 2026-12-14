import { createHash } from "node:crypto";
import { hashAccountUuid } from "../registry/account-identity.js";
import { FAST_SPEED, RecordType, SYNTHETIC_MODEL } from "./constants.js";

/** Counters of one response. Nothing else of the record is kept: no text, no tool input, no path. */
export interface TokenCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  readonly cacheRead: number;
  readonly webSearch: number;
}

export const ZERO_COUNTS: TokenCounts = {
  input: 0,
  output: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  webSearch: 0,
};

export interface OwnerRecord {
  readonly kind: "owner";
  /** First 6 hex characters of SHA-256 of the account uuid (the uuid itself is dropped here). */
  readonly accountHash: string;
  readonly sessionKey: string | null;
}

export interface ResponseRecord {
  readonly kind: "response";
  /** Stable digest of the request and message ids; null when the record has neither. */
  readonly dedupeKey: string | null;
  readonly atMs: number;
  readonly sessionKey: string | null;
  readonly model: string;
  readonly fast: boolean;
  readonly inferenceGeo: string | null;
  readonly counts: TokenCounts;
}

export type ParsedRecord = OwnerRecord | ResponseRecord;

const KEY_DIGEST_LENGTH = 16;

type Plain = Record<string, unknown>;

function asPlain(value: unknown): Plain | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Plain) : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function asCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function digest(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, KEY_DIGEST_LENGTH);
}

function dedupeKeyOf(record: Plain, message: Plain): string | null {
  const requestId = asText(record.requestId);
  const messageId = asText(message.id);
  if (messageId !== null) return digest(`${requestId ?? ""}:${messageId}`);
  const uuid = asText(record.uuid);
  return uuid === null ? null : digest(`uuid:${uuid}`);
}

function countsOf(usage: Plain): TokenCounts {
  const creation = asPlain(usage.cache_creation);
  const flatWrite = asCount(usage.cache_creation_input_tokens);
  let cacheWrite5m = creation === null ? flatWrite : asCount(creation.ephemeral_5m_input_tokens);
  const cacheWrite1h = creation === null ? 0 : asCount(creation.ephemeral_1h_input_tokens);
  // A breakdown that sums to nothing while the flat counter has tokens: the flat counter is the five-minute default.
  if (creation !== null && cacheWrite5m + cacheWrite1h === 0) cacheWrite5m = flatWrite;
  return {
    input: asCount(usage.input_tokens),
    output: asCount(usage.output_tokens),
    cacheWrite5m,
    cacheWrite1h,
    cacheRead: asCount(usage.cache_read_input_tokens),
    webSearch: asCount(asPlain(usage.server_tool_use)?.web_search_requests),
  };
}

/**
 * Reads one line of a Claude Code session file and keeps only what the counter needs: for an assistant record the
 * model, the timestamp, the usage counters and the ids that identify the response; for a `session-owner` record the
 * account hash. Anything else, a broken line or a record without the needed fields gives null. The text of the
 * conversation is never read into the result.
 */
export function parseRecord(line: string): ParsedRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const record = asPlain(parsed);
  if (record === null) return null;
  const sessionId = asText(record.sessionId);
  const sessionKey = sessionId === null ? null : digest(sessionId);
  if (record.type === RecordType.SessionOwner) {
    const uuid = asText(record.accountUuid);
    return uuid === null ? null : { kind: "owner", accountHash: hashAccountUuid(uuid), sessionKey };
  }
  if (record.type !== RecordType.Assistant) return null;
  const message = asPlain(record.message);
  const usage = asPlain(message?.usage);
  const model = asText(message?.model);
  const timestamp = asText(record.timestamp);
  if (
    message === null ||
    usage === null ||
    model === null ||
    model === SYNTHETIC_MODEL ||
    timestamp === null
  ) {
    return null;
  }
  const atMs = Date.parse(timestamp);
  if (Number.isNaN(atMs)) return null;
  return {
    kind: "response",
    dedupeKey: dedupeKeyOf(record, message),
    atMs,
    sessionKey,
    model,
    fast: usage.speed === FAST_SPEED,
    inferenceGeo: asText(usage.inference_geo),
    counts: countsOf(usage),
  };
}
