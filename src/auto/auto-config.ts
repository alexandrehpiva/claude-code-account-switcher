import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { ErrorCode } from "../core/error-codes.js";
import { notifySchema } from "../notify/settings.js";
import { isNotFound, readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { accountClassSchema } from "../registry/schema.js";
import { UserFacingError } from "../registry/user-error.js";
import { DEFAULT_WEEK_WINDOW_HOURS } from "./week-expiry.js";

export const DEFAULT_THRESHOLD_PERCENT = 85;
export const DEFAULT_MIN_MINUTES_BETWEEN_SWAPS = 30;
export const DEFAULT_RETURN_MARGIN_PERCENT = 20;
export const DEFAULT_PREFER_CLASS = "work";
/** A 5 h window reset within this many minutes pins the active account: it stays on it until close to the limit. */
export const DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES = 45;
/** A weekly reset within this many hours pins the active account: it stays on it until close to the limit. */
export const DEFAULT_NEAR_RESET_WEEK_HOURS = DEFAULT_WEEK_WINDOW_HOURS;
/** With a reset nearby, how far (in %) it keeps using the active account. */
export const DEFAULT_NEAR_RESET_CEILING_PERCENT = 98;
/** Above the threshold, a destination must be at least this many points lighter than the active account (ping-pong guard). */
export const DEFAULT_MIN_DESTINATION_GAIN_PERCENT = 5;
/** With the active account blocked, at 99% or about to overflow, a destination with at least this much headroom (in %) is accepted. */
export const DEFAULT_EMERGENCY_SLACK_PERCENT = 1;
/** A candidate with headroom below this (in %) is not considered. */
export const DEFAULT_MIN_CANDIDATE_SLACK_PERCENT = 5;
/** Usage projection horizon (min): covers the age of the measurement and the next run. */
export const DEFAULT_PROJECTION_HORIZON_MINUTES = 10;
/** How much of the history (min) goes into the usage-rate calculation. */
export const DEFAULT_PROJECTION_LOOKBACK_MINUTES = 30;
/** Harvest: another account's week resetting within this many hours makes it worth spending its leftover first. */
export const DEFAULT_HARVEST_WEEK_HOURS = DEFAULT_WEEK_WINDOW_HOURS;
/** Harvest: minimum leftover (in %) of the week about to reset for the two swaps to be worth it. */
export const DEFAULT_HARVEST_MIN_SLACK_PERCENT = 5;
/** Any window of the active account at or above this (in %) is an immediate exit, whatever the threshold says. */
export const DEFAULT_CEILING_PERCENT = 97;
/** The projection leaves when it reaches 100 minus this margin (in %) inside the horizon. */
export const DEFAULT_SAFETY_MARGIN_PERCENT = 3;
/** The recent slope (min) that counts as the short-window usage rate. */
export const DEFAULT_PROJECTION_SHORT_MINUTES = 5;
/** A usage rate is measured over at least this many minutes: one-point percentages 30 s apart would project absurd rates. */
export const DEFAULT_PROJECTION_MIN_SPAN_MINUTES = 2;
/** Multiplier on the measured rate, for agents that start between two measurements (1 = trust the measured rate). */
export const DEFAULT_PROJECTION_SAFETY_FACTOR = 1.25;
/** Adaptive check interval: shortest wait (s) between checks while usage is high or near an exit. */
export const DEFAULT_CHECK_MIN_SECONDS = 10;
/** How long (s) one measurement of the active account takes, at most: the floor of the interval and the lead of the projection. */
export const DEFAULT_MEASURE_LATENCY_SECONDS = 30;
/** Accounts other than the active one are measured for real when their numbers are older than this (s); below the 5 min cache. */
export const DEFAULT_INACTIVE_MEASURE_SECONDS = 240;
/** Adaptive check interval: longest wait (s) between checks while the account is idle. */
export const DEFAULT_CHECK_MAX_SECONDS = 300;
/** Minimum time (s) between two real measurements; a due check younger than this reuses the cache. */
export const DEFAULT_MIN_MEASURE_SECONDS = 5;
/** Capacity: a destination that would last fewer minutes than this under the current load is passed over for one that lasts longer. */
export const DEFAULT_MIN_RUNWAY_MINUTES = 15;
/** Capacity: when no load is known and sessions are open, a candidate is judged at this 5 h pace (points per minute; 0 = no floor). */
export const DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE = 1;
/** The active account could not be measured in this many runs in a row: it leaves for a measured account with headroom. */
export const DEFAULT_UNMEASURED_SWAP_ROUNDS = 3;
/**
 * Effective slack: week points one 5 h point costs. Measured on one Team account on 2026-12-11 (5 h +80 points while
 * the week rose +13), so 0.16; the run learns its own value per account from the history when it has enough.
 */
export const DEFAULT_WEEK_PER_FIVE_HOUR_POINT = 0.15;
/** Effective slack: a 5 h window that resets within this many minutes counts as renewed (its leftover is spent first). */
export const DEFAULT_FIVE_HOUR_RENEWAL_MINUTES = 30;
const MAX_PERCENT = 100;

// Waking sessions that a usage limit stopped (`cca wake`); see docs/SMART-SWAP.md, "Waking stopped sessions".
export const WAKE_MODES = ["off", "notify", "resume"] as const;
export type WakeMode = (typeof WAKE_MODES)[number];
/** Default: tell you which sessions stopped and ask you to send "continue"; nothing is typed for you. */
export const DEFAULT_WAKE_MODE: WakeMode = "notify";
export const DEFAULT_WAKE_PROMPT = "continue";
/** Sessions handled by one wake run; the rest wait for the next one. */
export const DEFAULT_WAKE_MAX_SESSIONS = 5;
const MAX_WAKE_SESSIONS = 50;
const MAX_WAKE_PROMPT_LENGTH = 500;

// Swap delivery (persistence and single-flight); see docs/SMART-SWAP.md, "Swap delivery".
/** An urgent swap keeps retrying for this long (min) before it is left to the next run; 0 turns persistence off. */
export const DEFAULT_SWAP_PERSIST_MINUTES = 5;
/** First wait (ms) between attempts of a persistent swap; it grows by half each time up to the maximum. */
export const DEFAULT_SWAP_RETRY_INITIAL_MS = 2000;
export const DEFAULT_SWAP_RETRY_MAX_MS = 5000;
/** Recent-write window (ms) of an urgent swap; the strict window (10 s) stays for manual and non-urgent swaps. */
export const DEFAULT_URGENT_RECENT_WRITE_MS = 2000;
/** How long (s) a run that lost the single-flight lock waits for the holder before giving up. */
export const DEFAULT_RUN_LOCK_WAIT_SECONDS = 30;
/** An urgent swap that needed at least this many seconds is mentioned in the notification. */
export const DEFAULT_SWAP_SLOW_NOTIFY_SECONDS = 30;

/**
 * Spend the account whose week is about to reset: while its weekly window resets within `harvestWeekHours` and has
 * leftover, it stays in use past the threshold and the ceilings until a window actually blocks it, then the slot moves
 * to the best other account, and comes back when the 5 h window reopens (see docs/SMART-SWAP.md, section 3). On by
 * default; turn it off to keep the plainer exit rules.
 */
export const DEFAULT_BURN_EXPIRING = true;
/** Environment variable that overrides `burnExpiring` for a process (`0`/`1`, `false`/`true`, `off`/`on`). */
export const BURN_EXPIRING_ENV = "CCA_AUTO_BURN_EXPIRING";

/**
 * `off`: never wake. `notify`: one message listing the stopped sessions. `resume`: also resume, with `claude --resume`,
 * the sessions whose process is gone (a session still open is only notified: a second process on the same session
 * would corrupt it).
 */
export const wakeConfigSchema = z.strictObject({
  mode: z.enum(WAKE_MODES).default(DEFAULT_WAKE_MODE),
  prompt: z.string().min(1).max(MAX_WAKE_PROMPT_LENGTH).default(DEFAULT_WAKE_PROMPT),
  maxSessions: z.number().int().min(1).max(MAX_WAKE_SESSIONS).default(DEFAULT_WAKE_MAX_SESSIONS),
});
export type WakeConfig = z.infer<typeof wakeConfigSchema>;
export function defaultWakeConfig(): WakeConfig {
  return {
    mode: DEFAULT_WAKE_MODE,
    prompt: DEFAULT_WAKE_PROMPT,
    maxSessions: DEFAULT_WAKE_MAX_SESSIONS,
  };
}

/**
 * A week window as saved. Reading accepts any old value (0, a number that is not a multiple of 5, a negative one, even
 * text; the last becomes NaN) so the monitor never breaks on it: the decision reads 15 h in its place and `auto config`
 * warns (see `week-expiry.ts`). The rule of 5 h steps is enforced where a value is written (`settings set`,
 * `auto enable`), never here.
 */
const weekWindowSchema = (fallback: number) =>
  z.union([z.number(), z.unknown().transform(() => Number.NaN)]).default(fallback);

const autoConfigShape = z.strictObject({
  version: z.literal(1),
  /** Master switch: false turns auto-swap off (the file and the parameters stay). */
  enabled: z.boolean(),
  /** true = you authorized swapping the real slot while not present. */
  unattended: z.boolean(),
  /** Who authorized it, free text (a record; never a secret). */
  authorizedBy: z.string().nullable(),
  authorizedAt: z.iso.datetime({ offset: true }).nullable(),
  thresholdPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_THRESHOLD_PERCENT),
  minMinutesBetweenSwaps: z.number().min(0).default(DEFAULT_MIN_MINUTES_BETWEEN_SWAPS),
  preferClass: accountClassSchema.default(DEFAULT_PREFER_CLASS),
  returnMarginPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_RETURN_MARGIN_PERCENT),
  notify: notifySchema.nullable().default(null),
  nearResetFiveHourMinutes: z.number().min(0).default(DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES),
  nearResetWeekHours: weekWindowSchema(DEFAULT_NEAR_RESET_WEEK_HOURS),
  nearResetCeilingPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_NEAR_RESET_CEILING_PERCENT),
  minDestinationGainPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_MIN_DESTINATION_GAIN_PERCENT),
  emergencySlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_EMERGENCY_SLACK_PERCENT),
  minCandidateSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_MIN_CANDIDATE_SLACK_PERCENT),
  projectionHorizonMinutes: z.number().min(0).default(DEFAULT_PROJECTION_HORIZON_MINUTES),
  projectionLookbackMinutes: z.number().min(0).default(DEFAULT_PROJECTION_LOOKBACK_MINUTES),
  harvestWeekHours: weekWindowSchema(DEFAULT_HARVEST_WEEK_HOURS),
  harvestMinSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_HARVEST_MIN_SLACK_PERCENT),
  ceilingPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_CEILING_PERCENT),
  safetyMarginPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_SAFETY_MARGIN_PERCENT),
  projectionShortMinutes: z.number().min(0).default(DEFAULT_PROJECTION_SHORT_MINUTES),
  projectionMinSpanMinutes: z.number().min(0).default(DEFAULT_PROJECTION_MIN_SPAN_MINUTES),
  projectionSafetyFactor: z.number().min(1).default(DEFAULT_PROJECTION_SAFETY_FACTOR),
  checkMinSeconds: z.number().min(5).default(DEFAULT_CHECK_MIN_SECONDS),
  checkMaxSeconds: z.number().min(5).default(DEFAULT_CHECK_MAX_SECONDS),
  minMeasureSeconds: z.number().min(0).default(DEFAULT_MIN_MEASURE_SECONDS),
  measureLatencySeconds: z.number().min(0).default(DEFAULT_MEASURE_LATENCY_SECONDS),
  weekPerFiveHourPoint: z.number().positive().default(DEFAULT_WEEK_PER_FIVE_HOUR_POINT),
  fiveHourRenewalMinutes: z.number().min(0).default(DEFAULT_FIVE_HOUR_RENEWAL_MINUTES),
  /** Every account spent: move to the one that returns first, so nothing has to be swapped when it resets. false = stay and wait. */
  moveToFirstReturn: z.boolean().default(true),
  burnExpiring: z.boolean().default(DEFAULT_BURN_EXPIRING),
  inactiveMeasureSeconds: z.number().min(0).default(DEFAULT_INACTIVE_MEASURE_SECONDS),
  unmeasuredSwapRounds: z.number().int().min(1).default(DEFAULT_UNMEASURED_SWAP_ROUNDS),
  /**
   * An agent session to wake when the measurement keeps failing or the active account passes the threshold without
   * a swap (`wa notify --kind question --session <id>`); null = a plain report to the owner.
   */
  alarmSessionId: z.string().min(1).nullable().default(null),
  // Swap delivery block.
  swapPersistMinutes: z.number().min(0).default(DEFAULT_SWAP_PERSIST_MINUTES),
  swapRetryInitialMs: z.number().min(100).default(DEFAULT_SWAP_RETRY_INITIAL_MS),
  swapRetryMaxMs: z.number().min(100).default(DEFAULT_SWAP_RETRY_MAX_MS),
  urgentRecentWriteMs: z.number().min(0).default(DEFAULT_URGENT_RECENT_WRITE_MS),
  runLockWaitSeconds: z.number().min(0).default(DEFAULT_RUN_LOCK_WAIT_SECONDS),
  swapSlowNotifySeconds: z.number().min(0).default(DEFAULT_SWAP_SLOW_NOTIFY_SECONDS),
  // Capacity-aware destination choice (see docs/SMART-SWAP.md).
  minRunwayMinutes: z.number().min(0).default(DEFAULT_MIN_RUNWAY_MINUTES),
  unknownLoadPercentPerMinute: z.number().min(0).default(DEFAULT_UNKNOWN_LOAD_PERCENT_PER_MINUTE),
  /** Optional relative window size per account id (tokens per percentage point); overrides the plan prior and the learned ratio. */
  capacityWeights: z.record(z.string().min(1), z.number().positive()).default({}),
  /** What to do with the Claude Code sessions a limit stopped, after a swap. */
  wake: wakeConfigSchema.default(defaultWakeConfig()),
});
export const autoConfigSchema = autoConfigShape
  .refine((config) => config.checkMinSeconds <= config.checkMaxSeconds, {
    message: "checkMinSeconds must not be greater than checkMaxSeconds",
    path: ["checkMinSeconds"],
  })
  .refine((config) => config.swapRetryInitialMs <= config.swapRetryMaxMs, {
    message: "swapRetryInitialMs must not be greater than swapRetryMaxMs",
    path: ["swapRetryInitialMs"],
  });
export type AutoConfig = z.infer<typeof autoConfigSchema>;

/** `authorizedBy` of a configuration that came from the built-in default and not from an explicit `cca auto enable`. */
export const DEFAULT_AUTHORIZED_BY = "default";

/**
 * The built-in default: automatic swap is ON (`enabled` and `unattended`), recorded as authorized by `default`. It is
 * what applies when there is no `auto.json`; nothing is written for it. A file that exists always wins over it.
 */
export function defaultAutoConfig(): AutoConfig {
  return autoConfigSchema.parse({
    version: 1,
    enabled: true,
    unattended: true,
    authorizedBy: DEFAULT_AUTHORIZED_BY,
    authorizedAt: null,
  });
}

/** What a process acts on for a stored value: the file when there is one, else the built-in default. One source of truth. */
export function effectiveAutoConfig(config: AutoConfig | null): AutoConfig {
  return config ?? defaultAutoConfig();
}

/** Unattended auto-swap applies with both switches on; with no file the default is on. */
export function isUnattendedAllowed(config: AutoConfig | null): boolean {
  const effective = effectiveAutoConfig(config);
  return effective.enabled && effective.unattended;
}

const ENV_ON = ["1", "true", "on", "yes"];
const ENV_OFF = ["0", "false", "off", "no"];

/** What `CCA_AUTO_BURN_EXPIRING` asks for: true, false, or null when it is unset or not a recognised value. */
export function burnExpiringFromEnv(env: Readonly<Record<string, string | undefined>>): boolean | null {
  const raw = env[BURN_EXPIRING_ENV]?.trim().toLowerCase();
  if (raw === undefined) return null;
  if (ENV_ON.includes(raw)) return true;
  return ENV_OFF.includes(raw) ? false : null;
}

/** The configuration a process acts on: the file, with the environment variables that override it applied. */
export function withEnvOverrides(
  config: AutoConfig,
  env: Readonly<Record<string, string | undefined>>,
): AutoConfig {
  const burn = burnExpiringFromEnv(env);
  return burn === null ? config : { ...config, burnExpiring: burn };
}

/** `auto.json` (0600, atomic write). A missing file means the built-in default (automatic swap on); `load()` returns null for it. */
export class AutoConfigStore {
  constructor(private readonly file: string) {}

  async load(): Promise<AutoConfig | null> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new UserFacingError("auto.json is not valid JSON. I did not touch it.", ErrorCode.ConfigInvalid);
    }
    if (raw === undefined) return null;
    const parsed = autoConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(root)")
        .join(", ");
      throw new UserFacingError(
        `auto.json has an unexpected format (fields: ${where}). I did not touch it.`,
        ErrorCode.ConfigInvalid,
      );
    }
    return parsed.data;
  }

  /** The file with the environment overrides applied: what a run decides with. Never write this back. */
  async loadEffective(env: Readonly<Record<string, string | undefined>>): Promise<AutoConfig | null> {
    const config = await this.load();
    return config === null ? null : withEnvOverrides(config, env);
  }

  /** Under the file lock, so two writers (two `cca`, or a `cca` and the app) never interleave. */
  async save(config: AutoConfig): Promise<void> {
    await withFileLock(this.file, () => writeJsonAtomic(this.file, autoConfigSchema.parse(config)));
  }

  /**
   * Changes the file under its lock only when it exists and is valid, and returns the result; `null` = there is no
   * file, nothing was written. An invalid file throws (nothing is written). For changes `cca` makes by itself.
   */
  async modifyIfPresent(change: (current: AutoConfig) => AutoConfig): Promise<AutoConfig | null> {
    return withFileLock(this.file, async () => {
      const current = await this.load();
      if (current === null) return null;
      const next = autoConfigSchema.parse(change(current));
      if (JSON.stringify(next) !== JSON.stringify(current)) await writeJsonAtomic(this.file, next);
      return next;
    });
  }

  /**
   * A short identifier of the file as it is now (a hash of its bytes; `absent` when there is no file). Two readings
   * with the same fingerprint saw the same `auto.json`.
   */
  async fingerprint(): Promise<string> {
    return this.fingerprintOfFile();
  }

  private async fingerprintOfFile(): Promise<string> {
    try {
      return createHash("sha256")
        .update(await readFile(this.file))
        .digest("hex");
    } catch (error) {
      if (isNotFound(error)) return "absent";
      throw error;
    }
  }

  /**
   * Read, change and write as one step under the file lock, so a change made by someone else in between is never
   * overwritten with an older copy. With `unchangedSince` (a `fingerprint()` taken earlier) it writes only if the
   * file is still exactly as it was then, and refuses with `state-changed` (nothing written) otherwise: this is
   * what a confirmation that took minutes uses, so a decision made on an old picture is never applied to a new one.
   */
  async modify(
    change: (current: AutoConfig | null) => AutoConfig,
    unchangedSince?: string,
  ): Promise<AutoConfig> {
    return withFileLock(this.file, async () => {
      if (unchangedSince !== undefined && (await this.fingerprintOfFile()) !== unchangedSince) {
        throw new UserFacingError(
          "The settings changed while waiting for the confirmation. Nothing was changed; ask again.",
          ErrorCode.StateChanged,
        );
      }
      const next = autoConfigSchema.parse(change(await this.load()));
      await writeJsonAtomic(this.file, next);
      return next;
    });
  }
}
