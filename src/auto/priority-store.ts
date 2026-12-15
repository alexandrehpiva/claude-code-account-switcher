import { rm } from "node:fs/promises";
import { z } from "zod";
import { ORIGIN_VALUES, type OriginName } from "../core/origin.js";
import type { AccountId } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";

/** Version of `priority.json` and of `priority-last-end.json`. */
export const PRIORITY_FILE_VERSION = 1;
/** Shortest and longest duration of a priority (minutes): 00:15 to 72:00. */
export const MIN_PRIORITY_MINUTES = 15;
export const MAX_PRIORITY_MINUTES = 72 * 60;
/** Percent of the 5 h window at which a priority lets its account go, when `--stop-at` is not given. */
export const DEFAULT_STOP_AT_PERCENT = 100;

/**
 * Where a priority stands. `holding`: the account is in the slot. `relaying`: its 5 h window is full, the normal
 * rule uses another account and the priority comes back when the window reopens. `waiting`: something prevents the
 * account from taking the slot (`waiting.kind`).
 */
export const PriorityPhase = { Holding: "holding", Relaying: "relaying", Waiting: "waiting" } as const;
export type PriorityPhase = (typeof PriorityPhase)[keyof typeof PriorityPhase];

export const PriorityWaitKind = { Folder: "folder", Reserved: "reserved", Guard: "guard" } as const;
export type PriorityWaitKind = (typeof PriorityWaitKind)[keyof typeof PriorityWaitKind];

/** Why a priority ended; the value of `lastEnd.reason` and of the `priority.ended` event. */
export const PriorityEndReason = {
  Cancelled: "cancelled",
  Expired: "expired",
  WeekExhausted: "week-exhausted",
  LoginInvalid: "login-invalid",
  Replaced: "replaced",
  ManualSwap: "manual-swap",
  AccountRemoved: "account-removed",
} as const;
export type PriorityEndReason = (typeof PriorityEndReason)[keyof typeof PriorityEndReason];

const END_REASONS = Object.values(PriorityEndReason) as [PriorityEndReason, ...PriorityEndReason[]];
const instant = z.iso.datetime({ offset: true });

const waitingSchema = z.strictObject({
  kind: z.enum([PriorityWaitKind.Folder, PriorityWaitKind.Reserved, PriorityWaitKind.Guard]),
  detail: z.string().max(300),
});

const prioritySchema = z.strictObject({
  version: z.literal(PRIORITY_FILE_VERSION),
  accountId: z.string().min(1),
  startedAt: instant,
  /** Absolute end instant: time zone, summer time and a sleeping computer do not move it. */
  until: instant,
  stopAtPercent: z.number().min(1).max(100),
  phase: z.enum([PriorityPhase.Holding, PriorityPhase.Relaying, PriorityPhase.Waiting]),
  phaseSince: instant,
  waiting: waitingSchema.nullable(),
  /** `relaying`: the account the slot is on meanwhile. */
  relayingTo: z.string().min(1).nullable(),
  /** `relaying`: when the 5 h window of the priority account reopens, when known. */
  returnAt: instant.nullable(),
  origin: z.enum(ORIGIN_VALUES),
});

const lastEndSchema = z.strictObject({
  version: z.literal(PRIORITY_FILE_VERSION),
  accountId: z.string().min(1),
  at: instant,
  reason: z.enum(END_REASONS),
});

export interface PriorityWaiting {
  readonly kind: PriorityWaitKind;
  readonly detail: string;
}

export interface PriorityState {
  readonly accountId: AccountId;
  readonly startedAt: string;
  readonly until: string;
  readonly stopAtPercent: number;
  readonly phase: PriorityPhase;
  readonly phaseSince: string;
  readonly waiting: PriorityWaiting | null;
  readonly relayingTo: AccountId | null;
  readonly returnAt: string | null;
  readonly origin: OriginName;
}

export interface PriorityLastEnd {
  readonly accountId: AccountId;
  readonly at: string;
  readonly reason: PriorityEndReason;
}

/** The part of the state that moves with the phase. */
export type PriorityPhasePatch = Pick<
  PriorityState,
  "phase" | "phaseSince" | "waiting" | "relayingTo" | "returnAt"
>;

export interface PriorityLoad {
  /** The priority in force; null = none, or the file is invalid (then `invalid` is true). */
  readonly priority: PriorityState | null;
  /** The file exists but does not read as a valid priority: it is ignored and the default rule decides. */
  readonly invalid: boolean;
}

/** Who a stored priority is: the same account started at the same instant. A replaced priority is not the same. */
export interface PriorityIdentity {
  readonly accountId: AccountId;
  readonly startedAt: string;
}

export function identityOf(priority: PriorityState): PriorityIdentity {
  return { accountId: priority.accountId, startedAt: priority.startedAt };
}

function sameIdentity(left: PriorityIdentity, right: PriorityIdentity): boolean {
  return left.accountId === right.accountId && left.startedAt === right.startedAt;
}

function stateOf(parsed: z.infer<typeof prioritySchema>): PriorityState {
  const { version: _version, ...state } = parsed;
  return state;
}

function fileOf(state: PriorityState): z.infer<typeof prioritySchema> {
  return prioritySchema.parse({ version: PRIORITY_FILE_VERSION, ...state });
}

/**
 * The priority in force (`priority.json`) and how the last one ended (`priority-last-end.json`). One priority at a
 * time. The file is written atomically (mode 0600) under a lock, and removed when the priority ends: only the end
 * record stays. Reading never throws: a missing, unreadable or invalid file means "no priority" (the invalid case is
 * flagged so the status can say so), because the monitor must never stop on a bad file.
 */
export class PriorityStore {
  constructor(
    private readonly file: string,
    private readonly lastEndFile: string,
  ) {}

  async load(): Promise<PriorityLoad> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      return { priority: null, invalid: true };
    }
    if (raw === undefined) return { priority: null, invalid: false };
    const parsed = prioritySchema.safeParse(raw);
    return parsed.success
      ? { priority: stateOf(parsed.data), invalid: false }
      : { priority: null, invalid: true };
  }

  async lastEnd(): Promise<PriorityLastEnd | null> {
    try {
      const parsed = lastEndSchema.safeParse(await readJsonIfExists(this.lastEndFile));
      if (!parsed.success) return null;
      const { version: _version, ...end } = parsed.data;
      return end;
    } catch {
      return null;
    }
  }

  /**
   * Starts a priority. Under the lock it reads the one in force, ends it as `replaced` (recording it) and writes the
   * new one. Returns the replaced priority, or null when there was none.
   */
  async start(state: PriorityState, now: Date): Promise<PriorityState | null> {
    return withFileLock(this.file, async () => {
      const previous = (await this.load()).priority;
      if (previous !== null) {
        await this.writeLastEnd({
          accountId: previous.accountId,
          at: now.toISOString(),
          reason: PriorityEndReason.Replaced,
        });
      }
      await writeJsonAtomic(this.file, fileOf(state));
      return previous;
    });
  }

  /**
   * Changes the phase fields of the priority `expected`. Nothing is written when none is in force, when another
   * priority took its place, or when nothing changed. Returns the state on disk afterwards (null = none).
   */
  async setPhase(expected: PriorityIdentity, patch: PriorityPhasePatch): Promise<PriorityState | null> {
    return withFileLock(this.file, async () => {
      const current = (await this.load()).priority;
      if (current === null || !sameIdentity(identityOf(current), expected)) return null;
      const next = { ...current, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(current)) await writeJsonAtomic(this.file, fileOf(next));
      return next;
    });
  }

  /** Moves the end instant (`priority extend`). Same rules as `setPhase`. */
  async setUntil(expected: PriorityIdentity, until: string): Promise<PriorityState | null> {
    return withFileLock(this.file, async () => {
      const current = (await this.load()).priority;
      if (current === null || !sameIdentity(identityOf(current), expected)) return null;
      const next = { ...current, until };
      await writeJsonAtomic(this.file, fileOf(next));
      return next;
    });
  }

  /**
   * Ends the priority: removes the file and records `lastEnd`. When `expected` is given, only that priority ends
   * (one that was replaced meanwhile stays). Returns the priority that ended, or null when there was nothing to end,
   * so two runs that decide the same end together report it only once. An invalid file is removed too.
   */
  async end(
    reason: PriorityEndReason,
    now: Date,
    expected?: PriorityIdentity,
  ): Promise<PriorityState | null> {
    return withFileLock(this.file, async () => {
      const { priority, invalid } = await this.load();
      if (priority === null) {
        if (invalid && expected === undefined) await rm(this.file, { force: true });
        return null;
      }
      if (expected !== undefined && !sameIdentity(identityOf(priority), expected)) return null;
      await this.writeLastEnd({ accountId: priority.accountId, at: now.toISOString(), reason });
      await rm(this.file, { force: true });
      return priority;
    });
  }

  private async writeLastEnd(end: PriorityLastEnd): Promise<void> {
    await writeJsonAtomic(this.lastEndFile, lastEndSchema.parse({ version: PRIORITY_FILE_VERSION, ...end }));
  }
}
