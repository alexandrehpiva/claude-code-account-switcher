/**
 * Leitura da saída de `claude -p /usage`. O formato e a lógica de leitura vêm do the assistant
 * (`src/agent/usage-probe.ts`, `parseUsage`/`resetsPt`; ADR-153): linhas como
 * `Current session: 88% used · resets Dec 3 at 9:30am (America/Sao_Paulo)` e `Current week (all models): ...`.
 * Aqui a saída vira `UsageSample` (horários em ISO), e linha desconhecida é ignorada, como lá.
 */
import type { AccountId, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, isValidTimeZone, type WallClock, wallClockOf, wallClockToDate } from "./time.js";

export interface ParsedUsageLine {
  /** `session` = janela de 5 horas; `week` = semana de todos os modelos; `week_model` = semana de um modelo. */
  readonly kind: "session" | "week" | "week_model";
  readonly label: string;
  readonly usedPercent: number;
  /** Texto do reset sem o fuso (`Dec 3 at 9:30am`). */
  readonly resetText: string | null;
  /** Fuso entre parênteses no fim do reset, quando presente. */
  readonly timeZone: string | null;
}

/** Mesma expressão do the assistant (usage-probe.ts), formato de saída de programa, não linguagem natural. */
const USAGE_LINE =
  /^\s*Current\s+(session|week)(?:\s*\(([^)]+)\))?\s*:\s*(\d{1,3})%\s*used(?:\s*[·•-]\s*resets\s+(.+?))?\s*$/i;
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
    const scope = (match[2] ?? "").trim();
    const kind: ParsedUsageLine["kind"] =
      match[1]?.toLowerCase() === "session"
        ? "session"
        : scope === "" || scope.toLowerCase() === "all models"
          ? "week"
          : "week_model";
    const resets = match[4]?.trim() ?? null;
    const zoneMatch = resets === null ? null : TRAILING_ZONE.exec(resets);
    lines.push({
      kind,
      label: scope,
      usedPercent: Math.min(100, Number(match[3])),
      resetText: resets === null ? null : resets.replace(TRAILING_ZONE, "").trim(),
      timeZone: zoneMatch?.[1]?.trim() || null,
    });
  }
  return lines;
}

/**
 * `Dec 3 at 9:30am` (ou só `9:30am`) em um fuso vira instante. Sem ano na saída: vale a próxima ocorrência
 * (ou a de até 36 h atrás, para reset recém-passado). Sem hora: fim do dia, o lado conservador para "bloqueada".
 * Formato desconhecido devolve null.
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

/** Converte as linhas lidas em amostra. Devolve null se não houver linha de sessão nem de semana. */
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
