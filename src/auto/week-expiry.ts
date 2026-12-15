// "Use the week that is about to expire": the rules of the two week windows (`harvestWeekHours` and
// `nearResetWeekHours`), the on/off switch, and the notices about a saved value that is not allowed. Pure: no disk.

/** The windows move in whole 5 h steps: one step is one full window of the 5 h limit. */
export const WEEK_WINDOW_STEP_HOURS = 5;
/** Smallest window. There is no largest one. */
export const MIN_WEEK_WINDOW_HOURS = 5;
export const DEFAULT_WEEK_WINDOW_HOURS = 15;
/** What the defaults were before the steps existed; a saved value of exactly this is moved to the new default once. */
export const PREVIOUS_WEEK_WINDOW_HOURS = 12;
/** Marker kept in `auto-modes.json` once the one-time change from 12 h to 15 h ran. */
export const WEEK_WINDOW_MIGRATION = "week-window-15";

export const WeekWindowField = {
  Harvest: "harvestWeekHours",
  NearReset: "nearResetWeekHours",
} as const;
export type WeekWindowField = (typeof WeekWindowField)[keyof typeof WeekWindowField];
export const WEEK_WINDOW_FIELDS: readonly WeekWindowField[] = Object.values(WeekWindowField);

export const WeekNoticeCode = {
  Invalid: "week-window-invalid",
  Migrated: "week-window-migrated",
  /** `auto-modes.json` exists but cannot be used (broken, unknown field, newer version): the defaults apply. */
  ModesFileInvalid: "modes-file-invalid",
  /** `priority.json` exists but cannot be used: it is ignored, as if there were no priority. */
  PriorityFileInvalid: "priority-file-invalid",
  /** There is no `auto.json`: the built-in default applies, and automatic swap is on. Derived; gone once a file exists. */
  AutoDefaultOn: "auto-default-on",
} as const;
export type WeekNoticeCode = (typeof WeekNoticeCode)[keyof typeof WeekNoticeCode];

/** A thing the user should know (`notices` of `auto status` and `auto config`): the week windows and the settings files. */
export interface WeekNotice {
  readonly code: WeekNoticeCode;
  readonly at: string;
  readonly message: string;
  /** `week-window-invalid` only: which field. */
  readonly field?: WeekWindowField;
}

/** The switch as the decision sees it; absent means on (a configuration built without `auto-modes.json`). */
export interface WeekExpiryFlag {
  readonly weekExpiryEnabled?: boolean;
}

/** Is `value` a window that is allowed: a whole multiple of 5, from 5 up, with no upper limit? */
export function isValidWeekWindow(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= MIN_WEEK_WINDOW_HOURS &&
    value % WEEK_WINDOW_STEP_HOURS === 0
  );
}

/** The window a decision uses: the saved value when it is allowed, otherwise the default (15 h). */
export function effectiveWeekWindowHours(value: unknown): number {
  return isValidWeekWindow(value) ? value : DEFAULT_WEEK_WINDOW_HOURS;
}

/** Why a value cannot be saved as a week window, or null when it can. The same text for `settings set`, `auto enable` and the app. */
export function validateWeekWindow(value: number): string | null {
  if (!Number.isFinite(value)) return "must be a number";
  if (value === 0) return "use a window of 5 h or more; to not use it, turn the switch off";
  // Below the minimum the message gives both rules: such a value is usually not a multiple either.
  if (value < MIN_WEEK_WINDOW_HOURS)
    return `use multiples of ${WEEK_WINDOW_STEP_HOURS}, with a minimum of ${MIN_WEEK_WINDOW_HOURS}`;
  if (value % WEEK_WINDOW_STEP_HOURS !== 0) return `use multiples of ${WEEK_WINDOW_STEP_HOURS}`;
  return null;
}

/**
 * Is the use of a week about to expire on for this configuration? The switch must not be off, and a saved
 * `harvestWeekHours` of 0 (what "never" used to be) reads as the switch off.
 */
export function weekExpiryActive(config: WeekExpiryFlag & { readonly harvestWeekHours: number }): boolean {
  return config.weekExpiryEnabled !== false && config.harvestWeekHours !== 0;
}

export interface WeekExpiryStatus {
  readonly enabled: boolean;
  readonly harvestWeekHours: number;
  readonly nearResetWeekHours: number;
}

/** `weekExpiry` of `auto status --json`: what the monitor acts on, after the rules above. */
export function weekExpiryStatus(
  config: { readonly harvestWeekHours: number; readonly nearResetWeekHours: number },
  switchOn: boolean,
): WeekExpiryStatus {
  return {
    enabled: weekExpiryActive({ harvestWeekHours: config.harvestWeekHours, weekExpiryEnabled: switchOn }),
    harvestWeekHours: effectiveWeekWindowHours(config.harvestWeekHours),
    nearResetWeekHours: effectiveWeekWindowHours(config.nearResetWeekHours),
  };
}

function invalidMessage(field: WeekWindowField, value: unknown): string {
  const shown =
    typeof value === "number" && Number.isFinite(value) ? String(value) : "a value that is not a number";
  if (field === WeekWindowField.Harvest && value === 0) {
    return "harvestWeekHours is 0 in auto.json: it is read as the switch off with a 15 h window. Save a window of 5 h or more to change it.";
  }
  return `${field} is ${shown} in auto.json, which is not allowed (use multiples of ${WEEK_WINDOW_STEP_HOURS}, minimum ${MIN_WEEK_WINDOW_HOURS}): it is read as ${DEFAULT_WEEK_WINDOW_HOURS} h. The file only changes when you save.`;
}

/** One `week-window-invalid` notice for each saved window that is not allowed (0, not a multiple of 5, below 5, not a number). */
export function weekWindowNotices(
  config: { readonly harvestWeekHours: unknown; readonly nearResetWeekHours: unknown },
  at: string,
): readonly WeekNotice[] {
  return WEEK_WINDOW_FIELDS.filter((field) => !isValidWeekWindow(config[field])).map((field) => ({
    code: WeekNoticeCode.Invalid,
    at,
    field,
    message: invalidMessage(field, config[field]),
  }));
}
