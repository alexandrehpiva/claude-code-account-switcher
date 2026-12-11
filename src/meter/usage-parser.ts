/**
 * Parser for the output of `claude -p /usage`, which prints lines such as
 * `Current session: 88% used · resets Dec 3 at 9:30am (America/New_York)` and `Current week (all models): ...`.
 * The output becomes a `UsageSample` (times in ISO); unknown lines are ignored.
 */
import type { AccountId, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, isValidTimeZone, type WallClock, wallClockOf, wallClockToDate } from "./time.js";

export interface ParsedUsageLine {
  /** `session` = 5-hour window; `week` = weekly window for all models; `week_model` = weekly window for one model. */
  readonly kind: "session" | "week" | "week_model";
  readonly label: string;
  readonly usedPercent: number;
  /** Reset text without the time zone (`Dec 3 at 9:30am`). */
  readonly resetText: string | null;
  /** Time zone in parentheses at the end of the reset text, when present. */
  readonly timeZone: string | null;
}

/**
 * Matches the program's fixed output format (not natural language). Heading (`Current session`, `Current week (all
 * models)`, `Session (5hr)`, `Weekly (7 day)`, `Weekly Fable`), a colon, the percentage, then optional `·` segments
 * in any number and order (`19m of 5h`, `day 3 of 7`, `resets ...`).
 */
const USAGE_LINE = /^\s*(?:Current\s+)?(session|week(?:ly)?)\b([^:]*):\s*(\d{1,3})%\s*used\b(.*)$/i;
const WEEK_ALL_SCOPE = /^(?:all\s+models|7[\s-]*days?)$/i;
const RESET_SEGMENT = /^resets\s+(.+)$/i;
const TRAILING_ZONE = /\s*\(([^)]*)\)\s*$/;
const MONTH_DAY_TIME = /^([A-Za-z]{3})[a-z]*\s+(\d{1,2})(?:\s+at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm))?$/i;
const TIME_ONLY = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i;
const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const END_OF_DAY = { hour: 23, minute: 59 } as const;
const STALE_RESET_TOLERANCE_MS = 36 * 3_600_000;

export function parseUsageOutput(output: string): ParsedUsageLine[] {
  const lines: ParsedUsageLine[] = [];
  for (const raw of output.split(/\r?\n/)) {
    const match = USAGE_LINE.exec(raw);
    if (!match) continue;
    const isSession = (match[1] ?? "").toLowerCase() === "session";
    // The scope is the text after the heading, without the parentheses: `(all models)` -> `all models`.
    const scope = (match[2] ?? "").replace(/[()]/g, "").trim();
    const kind: ParsedUsageLine["kind"] = isSession
      ? "session"
      : scope === "" || WEEK_ALL_SCOPE.test(scope)
        ? "week"
        : "week_model";
    const resets =
      (match[4] ?? "")
        .split(/\s*[·•]\s*|\s+-\s+/)
        .map((segment) => RESET_SEGMENT.exec(segment.trim())?.[1]?.trim())
        .find((text) => text !== undefined) ?? null;
    const zoneMatch = resets === null ? null : TRAILING_ZONE.exec(resets);
    lines.push({
      kind,
      label: isSession ? "" : kind === "week" && scope === "" ? "" : scope,
      usedPercent: Math.min(100, Number(match[3])),
      resetText: resets === null ? null : resets.replace(TRAILING_ZONE, "").trim(),
      timeZone: zoneMatch?.[1]?.trim() || null,
    });
  }
  return lines;
}

/**
 * `Dec 3 at 9:30am` (or just `9:30am`) in a time zone becomes an instant. The output has no year, so the next
 * occurrence wins (or one up to 36 h ago, for a reset that has just passed). Without a time: end of day, the
 * conservative side for "blocked". An unknown format returns null.
 */
export function parseResetText(text: string, now: Date, timeZone: string): Date | null {
  const today = wallClockOf(now, timeZone);
  const monthDay = MONTH_DAY_TIME.exec(text.trim());
  if (monthDay) {
    const month = MONTHS[(monthDay[1] ?? "").toLowerCase()];
    if (month === undefined) return null;
    const time = timeOf(monthDay[3], monthDay[4], monthDay[5]);
    const at = (year: number): Date =>
      wallClockToDate({ year, month, day: Number(monthDay[2]), ...time }, timeZone);
    const thisYear = at(today.year);
    return thisYear.getTime() >= now.getTime() - STALE_RESET_TOLERANCE_MS ? thisYear : at(today.year + 1);
  }
  const timeOnly = TIME_ONLY.exec(text.trim());
  if (timeOnly) {
    const time = timeOf(timeOnly[1], timeOnly[2], timeOnly[3]);
    const todayAt = wallClockToDate(
      { year: today.year, month: today.month, day: today.day, ...time },
      timeZone,
    );
    if (todayAt.getTime() >= now.getTime()) return todayAt;
    const tomorrow = new Date(Date.UTC(today.year, today.month - 1, today.day + 1));
    return wallClockToDate(
      {
        year: tomorrow.getUTCFullYear(),
        month: tomorrow.getUTCMonth() + 1,
        day: tomorrow.getUTCDate(),
        ...time,
      },
      timeZone,
    );
  }
  return null;
}

function timeOf(
  hour: string | undefined,
  minute: string | undefined,
  meridiem: string | undefined,
): Pick<WallClock, "hour" | "minute"> {
  if (hour === undefined || meridiem === undefined) return END_OF_DAY;
  const twelveHour = Number(hour) % 12;
  return {
    hour: meridiem.toLowerCase() === "pm" ? twelveHour + 12 : twelveHour,
    minute: Number(minute ?? 0),
  };
}

export interface UsageToSampleOptions {
  readonly accountId: AccountId;
  readonly now: Date;
  readonly source: UsageSample["source"];
  readonly defaultTimeZone?: string;
}

/** Converts the parsed lines into a sample. Returns null when there is neither a session nor a week line. */
export function usageLinesToSample(
  lines: readonly ParsedUsageLine[],
  options: UsageToSampleOptions,
): UsageSample | null {
  const session = lines.find((line) => line.kind === "session");
  const week = lines.find((line) => line.kind === "week");
  if (session === undefined && week === undefined) return null;
  const resetOf = (line: ParsedUsageLine | undefined): string | null => {
    if (line?.resetText == null) return null;
    const zone =
      line.timeZone !== null && isValidTimeZone(line.timeZone)
        ? line.timeZone
        : (options.defaultTimeZone ?? DEFAULT_TIME_ZONE);
    return parseResetText(line.resetText, options.now, zone)?.toISOString() ?? null;
  };
  const fiveHourPercent = session?.usedPercent ?? null;
  const weeklyPercent = week?.usedPercent ?? null;
  return {
    accountId: options.accountId,
    measuredAt: options.now.toISOString(),
    source: options.source,
    fiveHourPercent,
    fiveHourResetsAt: resetOf(session),
    weeklyPercent,
    weeklyResetsAt: resetOf(week),
    blocked: (fiveHourPercent ?? 0) >= 100 || (weeklyPercent ?? 0) >= 100,
  };
}
