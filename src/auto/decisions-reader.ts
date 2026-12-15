import { readFile } from "node:fs/promises";
import { z } from "zod";
import { AppError } from "../app/errors.js";
import { ErrorCode } from "../core/error-codes.js";
import type { OriginName } from "../core/origin.js";
import { EVENTS_ROTATED_KEEP, EventType } from "../integration/events.js";
import { isNotFound } from "../registry/atomic-file.js";

/** Entries `cca auto decisions` returns when `--limit` is not given. */
export const DECISIONS_DEFAULT_LIMIT = 20;
/** Most entries one call returns. */
export const DECISIONS_MAX_LIMIT = 200;

/** What a decision came to (`action` of the entry). */
export const DecisionAction = { Keep: "keep", Swap: "swap", Undecided: "undecided" } as const;
export type DecisionAction = (typeof DecisionAction)[keyof typeof DecisionAction];

/** `action` the monitor writes when the guard has swapping paused: nothing is swapped, so it reads as a keep. */
const PAUSED_ACTION = "paused";

/** One account that was not chosen, with its stable code. */
export interface RejectedEntry {
  readonly accountId: string;
  readonly reason: string;
}

/** One `auto.decision` event as `cca auto decisions --json` lists it (docs/APP-PROTOCOL.md). */
export interface DecisionEntry {
  readonly at: string;
  readonly action: DecisionAction;
  readonly reason: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly applied: boolean;
  readonly unattended: boolean;
  readonly origin?: OriginName;
  readonly worstPercent?: number;
  readonly message: string;
  readonly rejected: readonly RejectedEntry[];
}

/** The part of a decision `cca auto status --json` shows as `lastDecision`. */
export type LastDecision = Pick<
  DecisionEntry,
  "at" | "action" | "reason" | "from" | "to" | "message" | "rejected"
>;

const eventSchema = z.object({
  type: z.literal(EventType.AutoDecision),
  at: z.string(),
  action: z.string(),
  reason: z.string(),
  from: z.string().nullable().default(null),
  to: z.string().nullable().default(null),
  applied: z.boolean().default(false),
  unattended: z.boolean().default(false),
  origin: z.string().optional(),
  worstPercent: z.number().nullable().optional(),
  message: z.string(),
  rejected: z.array(z.object({ accountId: z.string(), reason: z.string() })).default([]),
});

function actionOf(raw: string): DecisionAction | null {
  if (raw === PAUSED_ACTION) return DecisionAction.Keep;
  return Object.values(DecisionAction).find((action) => action === raw) ?? null;
}

/** The entry of one line of `events.jsonl`, or `null` when the line is not a decision (another event type, a repair, bad JSON). */
function entryOf(line: string): DecisionEntry | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = eventSchema.safeParse(raw);
  if (!parsed.success) return null;
  const event = parsed.data;
  const action = actionOf(event.action);
  if (action === null) return null;
  return {
    at: event.at,
    action,
    reason: event.reason,
    from: event.from,
    to: event.to,
    applied: event.applied,
    unattended: event.unattended,
    ...(event.origin === undefined ? {} : { origin: event.origin as OriginName }),
    ...(typeof event.worstPercent === "number" ? { worstPercent: event.worstPercent } : {}),
    message: event.message,
    rejected: event.rejected,
  };
}

async function linesOf(file: string): Promise<string[]> {
  try {
    return (await readFile(file, "utf8")).split("\n");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

/**
 * The newest `limit` events that `pick` accepts, newest first. Reads `events.jsonl` and, only while more are needed,
 * its rotated files (`.1` is the newest). Read-only: a missing file is an empty list; `pick` decides which lines count.
 */
export async function readNewestEvents<T>(
  eventsFile: string,
  pick: (line: string) => T | null,
  limit: number,
): Promise<T[]> {
  const files = [eventsFile];
  for (let index = 1; index <= EVENTS_ROTATED_KEEP; index += 1) files.push(`${eventsFile}.${index}`);
  const found: T[] = [];
  for (const file of files) {
    const lines = await linesOf(file);
    for (let index = lines.length - 1; index >= 0 && found.length < limit; index -= 1) {
      const entry = pick(lines[index] ?? "");
      if (entry !== null) found.push(entry);
    }
    if (found.length >= limit) break;
  }
  return found;
}

/** The newest `limit` decisions, newest first; a line that is not a decision is skipped. */
export async function readDecisions(eventsFile: string, limit: number): Promise<DecisionEntry[]> {
  return readNewestEvents(eventsFile, entryOf, limit);
}

const migrationSchema = z.object({
  type: z.literal(EventType.ConfigMigrated),
  at: z.string(),
  reason: z.string(),
  message: z.string(),
});
export type MigrationEvent = z.infer<typeof migrationSchema>;

function migrationOf(line: string): MigrationEvent | null {
  try {
    const parsed = migrationSchema.safeParse(JSON.parse(line));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The newest `limit` `config.migrated` events, newest first (what `week-window-migrated` is made from). */
export async function readMigrationEvents(eventsFile: string, limit: number): Promise<MigrationEvent[]> {
  return readNewestEvents(eventsFile, migrationOf, limit);
}

/** The newest decision, in the shape of `lastDecision` in `cca auto status`; `null` when there is none. */
export async function lastDecisionOf(eventsFile: string): Promise<LastDecision | null> {
  const [latest] = await readDecisions(eventsFile, 1);
  if (latest === undefined) return null;
  const { at, action, reason, from, to, message, rejected } = latest;
  return { at, action, reason, from, to, message, rejected };
}

/** `--limit`: a whole number from 1 to 200; anything else is `invalid-value`. */
export function parseDecisionsLimit(raw: string | undefined): number {
  if (raw === undefined) return DECISIONS_DEFAULT_LIMIT;
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < 1 || value > DECISIONS_MAX_LIMIT) {
    throw new AppError(
      ErrorCode.InvalidValue,
      `limit: must be a whole number from 1 to ${DECISIONS_MAX_LIMIT}`,
    );
  }
  return value;
}
