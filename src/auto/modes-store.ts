// `auto-modes.json`: the modes and variants of auto-swap, in a file of their own next to the strict `auto.json`, so a
// `cca` that predates them keeps reading `auto.json` untouched. Read never throws (the monitor must not break on it);
// a write under the file lock refuses to replace a file it cannot read.
import { z } from "zod";
import { ErrorCode } from "../core/error-codes.js";
import type { CcaPaths } from "../core/paths.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";

export const AUTO_MODES_VERSION = 1;

export const AutoMode = { Default: "default", Balance: "balance" } as const;
export type AutoMode = (typeof AutoMode)[keyof typeof AutoMode];
export const AUTO_MODES: readonly AutoMode[] = Object.values(AutoMode);

export const DEFAULT_BALANCE_SPREAD_POINTS = 25;
export const DEFAULT_BALANCE_FLOOR_PERCENT = 15;
export const DEFAULT_BALANCE_WEEK_WEIGHT = 1.5;

const balanceSchema = z.strictObject({
  spreadPoints: z.number().min(0).default(DEFAULT_BALANCE_SPREAD_POINTS),
  floorPercent: z.number().min(0).default(DEFAULT_BALANCE_FLOOR_PERCENT),
  weekWeight: z.number().min(0).default(DEFAULT_BALANCE_WEEK_WEIGHT),
});

const autoModesSchema = z.strictObject({
  /** Anything but 1 (a newer file) is invalid here: this `cca` does not know what the fields mean. */
  version: z.literal(AUTO_MODES_VERSION),
  mode: z.enum([AutoMode.Default, AutoMode.Balance]).default(AutoMode.Default),
  /** Decide as always, but send the notice of what would be swapped instead of swapping. */
  notifyOnly: z.boolean().default(false),
  /** After a manual swap, do not undo it for this many minutes (a block still moves); 0 = off. */
  respectManualMinutes: z.number().int().min(0).default(0),
  /** "Use the week that is about to expire": no burn and no harvest when off. */
  weekExpiryEnabled: z.boolean().default(true),
  balance: balanceSchema.default(balanceSchema.parse({})),
  /**
   * Accounts the owner never wants chosen as an automatic destination (`account set-auto-swap <id> off`). Kept here and
   * not in the account registry: that file is strict, so an extra field would make an older `cca` reject it.
   */
  excludedAccounts: z.array(z.string().min(1)).default([]),
  /** One-time changes already applied (for example `week-window-15`). */
  migrations: z.array(z.string().min(1)).default([]),
});
export type AutoModes = z.infer<typeof autoModesSchema>;

export function defaultAutoModes(): AutoModes {
  return autoModesSchema.parse({ version: AUTO_MODES_VERSION });
}

export interface AutoModesReading {
  /** The file as read, or the defaults when it is missing or invalid. */
  readonly modes: AutoModes;
  /** true = the file exists but could not be used (broken JSON, wrong shape, a newer version): the defaults apply. */
  readonly problem: boolean;
  /** false = there is no file. */
  readonly found: boolean;
}

/** Reads `auto-modes.json`. Never throws: a missing file is the defaults, an unusable one is the defaults with `problem`. */
export async function readAutoModes(paths: Pick<CcaPaths, "autoModesFile">): Promise<AutoModesReading> {
  try {
    const raw = await readJsonIfExists(paths.autoModesFile);
    if (raw === undefined) return { modes: defaultAutoModes(), problem: false, found: false };
    const parsed = autoModesSchema.safeParse(raw);
    if (parsed.success) return { modes: parsed.data, problem: false, found: true };
  } catch {
    // Broken JSON or an unreadable file: the same as an invalid one.
  }
  return { modes: defaultAutoModes(), problem: true, found: true };
}

/**
 * Changes the file as one step under its lock, from what is in the file now, and returns the result. A missing file
 * starts from the defaults. A file that exists but cannot be used is never replaced: it may belong to a newer `cca`.
 * Nothing is written when the mutator returns an equal value.
 */
export async function updateAutoModes(
  paths: Pick<CcaPaths, "autoModesFile">,
  mutator: (current: AutoModes) => AutoModes,
): Promise<AutoModes> {
  return withFileLock(paths.autoModesFile, async () => {
    const reading = await readAutoModes(paths);
    if (reading.problem) {
      throw new UserFacingError(
        "auto-modes.json is not valid or comes from a newer cca. I did not touch it.",
        ErrorCode.ConfigInvalid,
      );
    }
    const next = autoModesSchema.parse(mutator(reading.modes));
    if (JSON.stringify(next) !== JSON.stringify(reading.modes)) {
      await writeJsonAtomic(paths.autoModesFile, next);
    }
    return next;
  });
}
