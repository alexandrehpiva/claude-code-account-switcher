import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { accountClassSchema } from "../registry/schema.js";
import { UserFacingError } from "../registry/user-error.js";

export const DEFAULT_THRESHOLD_PERCENT = 90;
export const DEFAULT_MIN_MINUTES_BETWEEN_SWAPS = 30;
export const DEFAULT_RETURN_MARGIN_PERCENT = 20;
export const DEFAULT_PREFER_CLASS = "work";
/** A 5 h window reset within this many minutes pins the active account: it stays on it until close to the limit. */
export const DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES = 45;
/** A weekly reset within this many hours pins the active account: it stays on it until close to the limit. */
export const DEFAULT_NEAR_RESET_WEEK_HOURS = 12;
/** With a reset nearby, how far (in %) it keeps using the active account. */
export const DEFAULT_NEAR_RESET_CEILING_PERCENT = 98;
/** A candidate with headroom below this (in %) is not considered. */
export const DEFAULT_MIN_CANDIDATE_SLACK_PERCENT = 5;
/** Usage projection horizon (min): covers the age of the measurement and the next run. */
export const DEFAULT_PROJECTION_HORIZON_MINUTES = 10;
/** How much of the history (min) goes into the usage-rate calculation. */
export const DEFAULT_PROJECTION_LOOKBACK_MINUTES = 30;
/** Harvest: another account's week resetting within this many hours makes it worth spending its leftover first. */
export const DEFAULT_HARVEST_WEEK_HOURS = 12;
/** Harvest: minimum leftover (in %) of the week about to reset for the two swaps to be worth it. */
export const DEFAULT_HARVEST_MIN_SLACK_PERCENT = 5;
const MAX_PERCENT = 100;

/**
 * Advanced override: a custom notification program (argv, no shell; the text goes through stdin). When absent
 * (the default), notifications go through the WhatsApp Agent Assistant when it is installed.
 */
const notifySchema = z.strictObject({ command: z.array(z.string().min(1)).min(1) });

export const autoConfigSchema = z.strictObject({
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
  nearResetWeekHours: z.number().min(0).default(DEFAULT_NEAR_RESET_WEEK_HOURS),
  nearResetCeilingPercent: z.number().min(1).max(MAX_PERCENT).default(DEFAULT_NEAR_RESET_CEILING_PERCENT),
  minCandidateSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_MIN_CANDIDATE_SLACK_PERCENT),
  projectionHorizonMinutes: z.number().min(0).default(DEFAULT_PROJECTION_HORIZON_MINUTES),
  projectionLookbackMinutes: z.number().min(0).default(DEFAULT_PROJECTION_LOOKBACK_MINUTES),
  harvestWeekHours: z.number().min(0).default(DEFAULT_HARVEST_WEEK_HOURS),
  harvestMinSlackPercent: z.number().min(0).max(MAX_PERCENT).default(DEFAULT_HARVEST_MIN_SLACK_PERCENT),
});
export type AutoConfig = z.infer<typeof autoConfigSchema>;

export function defaultAutoConfig(): AutoConfig {
  return autoConfigSchema.parse({
    version: 1,
    enabled: false,
    unattended: false,
    authorizedBy: null,
    authorizedAt: null,
  });
}

/** Unattended auto-swap only applies with both switches on. */
export function isUnattendedAllowed(config: AutoConfig | null): config is AutoConfig {
  if (config === null) return false;
  return config.enabled && config.unattended;
}

/** `auto.json` (0600, atomic write). A missing file means nothing is authorized. */
export class AutoConfigStore {
  constructor(private readonly file: string) {}

  async load(): Promise<AutoConfig | null> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new UserFacingError("auto.json is not valid JSON. I did not touch it.");
    }
    if (raw === undefined) return null;
    const parsed = autoConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(root)")
        .join(", ");
      throw new UserFacingError(`auto.json has an unexpected format (fields: ${where}). I did not touch it.`);
    }
    return parsed.data;
  }

  async save(config: AutoConfig): Promise<void> {
    await writeJsonAtomic(this.file, autoConfigSchema.parse(config));
  }
}
