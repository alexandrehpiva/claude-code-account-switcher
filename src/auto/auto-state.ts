import { z } from "zod";
import type { AccountId } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { SwapOutcome } from "../swap/constants.js";
import { ObservedWindow } from "./observed-rejection.js";
import { type HarvestState, type UnattendedDecision, UnattendedReason } from "./unattended-decision.js";

const autoStateSchema = z.strictObject({
  version: z.literal(1),
  /** When the last auto-swap finished. */
  lastSwapAt: z.iso.datetime({ offset: true }).nullable(),
  /** "No candidate" situation already notified (set of accounts + comeback time). */
  noCandidateKey: z.string().nullable(),
  /** Candidates lighter than the active account, but by less than the minimum gain, already notified (situation key). */
  noGainKey: z.string().nullable().default(null),
  /** Swap failure already notified (from -> to). */
  failureKey: z.string().nullable(),
  /** Harvest in progress: harvested account, origin account and reset of the harvested week. An old file means none. */
  harvest: z
    .strictObject({
      harvestedAccountId: z.string().min(1),
      returnToAccountId: z.string().min(1),
      weekResetsAt: z.iso.datetime({ offset: true }),
    })
    .nullable()
    .default(null),
  /** Swap refused because of recent slot writes in consecutive runs (from -> to, runs, whether already notified). */
  refusal: z
    .strictObject({
      key: z.string().min(1),
      rounds: z.number().int().min(1),
      notified: z.boolean(),
    })
    .nullable()
    .default(null),
  /** Earliest time the next scheduled run should measure; the runs before it exit at once. null = no wait. */
  nextCheckAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** When the last scheduled tick started, measured or not (a heartbeat: a silent monitor leaves a gap here). */
  lastTickAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** When the accounts other than the active one were last measured for real; they are measured less often. */
  othersMeasuredAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** Since when every account has been spent (all at the limit or blocked); null = not in that situation. Cleared when one returns. */
  exhaustedSince: z.iso.datetime({ offset: true }).nullable().default(null),
  /** Newest limit record seen in the session transcripts; only newer ones count as a new signal. */
  lastLimitScanAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** When usage was last really measured (not read from the cache). */
  lastMeasuredAt: z.iso.datetime({ offset: true }).nullable().default(null),
  /** Consecutive runs in which the active account could not be measured. */
  unmeasuredRounds: z.number().int().min(0).default(0),
  /** Alarm already sent for this situation (kind + account), so it is sent once until the situation changes. */
  alarmKey: z.string().nullable().default(null),
  /** Identity problems already told to the owner (see `identityAlertKey`); null = none told. */
  identityAlertKey: z.string().nullable().default(null),
  /** The guard's heartbeat went stale: since when it is suspected, and whether the owner was already told. null = guard fine. */
  guardAlert: z
    .strictObject({
      heartbeatAt: z.string().min(1),
      suspectSince: z.iso.datetime({ offset: true }),
      alerted: z.boolean(),
    })
    .nullable()
    .default(null),
  /** The last `auto.decision` event written (action, reason, time): a repeated `keep` is not written again for a while. */
  lastDecisionEvent: z
    .strictObject({
      action: z.string().min(1),
      reason: z.string().min(1),
      at: z.iso.datetime({ offset: true }),
    })
    .nullable()
    .default(null),
  /**
   * Usage limits already observed, kept until that window resets. A later `/usage` that still shows headroom
   * does not make the account a destination again. An old file means none.
   */
  observedRejections: z
    .array(
      z.strictObject({
        accountId: z.string().min(1),
        at: z.iso.datetime({ offset: true }),
        until: z.iso.datetime({ offset: true }),
        window: z.enum([ObservedWindow.FiveHour, ObservedWindow.Week]),
      }),
    )
    .default([]),
});
export type AutoState = z.infer<typeof autoStateSchema>;
/** What can be saved: the newer fields are optional (default to null), as in the older file. */
export type AutoStateInput = z.input<typeof autoStateSchema>;

export function emptyAutoState(): AutoState {
  return {
    version: 1,
    lastSwapAt: null,
    noCandidateKey: null,
    failureKey: null,
    noGainKey: null,
    harvest: null,
    refusal: null,
    nextCheckAt: null,
    lastTickAt: null,
    lastMeasuredAt: null,
    othersMeasuredAt: null,
    exhaustedSince: null,
    lastLimitScanAt: null,
    unmeasuredRounds: 0,
    alarmKey: null,
    identityAlertKey: null,
    guardAlert: null,
    lastDecisionEvent: null,
    observedRejections: [],
  };
}

/**
 * Harvest state after this run. A `committed` swap for `harvest-expiring` opens the harvest (reset of the
 * harvested week = expiry of the destination's headroom in the ranking; without it, no harvest). Any other
 * `committed` swap ends it. Without a swap, the harvest only continues if the harvested account is still active.
 */
export function nextHarvestState(
  current: HarvestState | null,
  decision: UnattendedDecision,
  outcome: string | null,
  activeAfter: AccountId | null,
): HarvestState | null {
  if (outcome === SwapOutcome.Committed) {
    if (decision.reason !== UnattendedReason.HarvestExpiring) return null;
    if (decision.to === null || decision.from === null) return null;
    const entry = decision.ranking.find((candidate) => candidate.accountId === decision.to);
    if (entry === undefined || entry.slackExpiresAt === null) return null;
    return {
      harvestedAccountId: decision.to,
      returnToAccountId: decision.from,
      weekResetsAt: entry.slackExpiresAt.toISOString(),
    };
  }
  if (current !== null && current.harvestedAccountId === activeAfter) return current;
  return null;
}

/** Auto-swap memory (`auto-state.json`). An unreadable file is treated as empty: it only costs a repeated notification. */
export class AutoStateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<AutoState> {
    try {
      const parsed = autoStateSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : emptyAutoState();
    } catch {
      return emptyAutoState();
    }
  }

  async save(state: AutoStateInput): Promise<void> {
    await writeJsonAtomic(this.file, autoStateSchema.parse(state));
  }

  /**
   * Applies a patch to the latest state on disk, under the file lock, and returns the result. A run can last minutes
   * (a persistent swap) while a scheduled tick and the limit hook write the same file, so a snapshot loaded at the
   * start must never be written back whole: only the fields the caller changes are taken from it. A patch that
   * changes nothing writes nothing.
   */
  async update(patch: Partial<AutoState>): Promise<AutoState> {
    return withFileLock(this.file, async () => {
      const latest = await this.load();
      const next = { ...latest, ...patch };
      if (JSON.stringify(next) !== JSON.stringify(latest)) await this.save(next);
      return next;
    });
  }
}
