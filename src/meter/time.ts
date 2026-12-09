/** Fallback time zone, used when the `/usage` output has no time zone or names one that does not exist. */
export const DEFAULT_TIME_ZONE = "UTC";

const MS_PER_MINUTE = 60_000;

export interface WallClock {
  readonly year: number;
  readonly month: number; // 1..12
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Wall-clock time of an instant in a time zone. */
export function wallClockOf(date: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(date);
  const pick = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour"),
    minute: pick("minute"),
  };
}

/** UTC instant that corresponds to a wall-clock time in a time zone (resolves daylight saving time in two passes). */
export function wallClockToDate(wall: WallClock, timeZone: string): Date {
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  let guess = asUtc - offsetMinutes(new Date(asUtc), timeZone) * MS_PER_MINUTE;
  guess = asUtc - offsetMinutes(new Date(guess), timeZone) * MS_PER_MINUTE;
  return new Date(guess);
}

/** Short label of a time zone at an instant: `UTC`, `GMT-3`... (what `Intl` gives for the zone; the zone name when it gives none). */
export function zoneLabel(date: Date, timeZone: string): string {
  const part = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
    .formatToParts(date)
    .find((entry) => entry.type === "timeZoneName");
  return part?.value ?? timeZone;
}

/** `2026-12-08 14:30 UTC` in the given time zone, always with the zone label so a reader never has to guess it. */
export function formatInstant(value: Date | string, timeZone: string = DEFAULT_TIME_ZONE): string {
  const date = typeof value === "string" ? new Date(value) : value;
  const wall = wallClockOf(date, timeZone);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${wall.year}-${two(wall.month)}-${two(wall.day)} ${two(wall.hour)}:${two(wall.minute)} ${zoneLabel(date, timeZone)}`;
}

function offsetMinutes(date: Date, timeZone: string): number {
  const wall = wallClockOf(date, timeZone);
  const shown = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const truncated = Math.floor(date.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE;
  return (shown - truncated) / MS_PER_MINUTE;
}
