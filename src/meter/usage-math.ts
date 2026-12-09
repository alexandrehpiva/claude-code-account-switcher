import type { UsageSample } from "../core/types.js";

const FULL_PERCENT = 100;

/** A amostra traz alguma informação útil (percentual de alguma janela ou bloqueio)? */
export function hasUsageData(sample: UsageSample): boolean {
  return sample.blocked || sample.fiveHourPercent !== null || sample.weeklyPercent !== null;
}

/** Percentual de uma janela agora: se o reset dela já passou, o contador voltou a zero. */
export function effectivePercent(percent: number | null, resetsAt: string | null, now: Date): number | null {
  if (percent === null) return null;
  if (resetsAt !== null && Date.parse(resetsAt) <= now.getTime()) return 0;
  return percent;
}

export interface BlockState {
  readonly blocked: boolean;
  /** Quando volta; null = bloqueada sem horário de volta conhecido. */
  readonly until: Date | null;
}

/**
 * Conta bloqueada agora? Vale o aviso `blocked` da amostra ou janela em 100%, mas só enquanto o reset da janela
 * não passou (reset passado = amostra velha, a conta já voltou). A volta é o reset da janela estourada; se não
 * der para saber qual estourou, o reset futuro mais próximo.
 */
export function blockState(sample: UsageSample, now: Date): BlockState {
  const windows = [
    { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt },
    { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt },
  ];
  const futureResets = windows.flatMap((window) => futureReset(window.resetsAt, now));
  const full = windows.filter((window) => (window.percent ?? 0) >= FULL_PERCENT);
  const fullResets = full.flatMap((window) => futureReset(window.resetsAt, now));

  if (full.length > 0) {
    if (fullResets.length === 0 && full.every((window) => window.resetsAt === null)) {
      return { blocked: true, until: null };
    }
    return fullResets.length === 0
      ? { blocked: false, until: null }
      : { blocked: true, until: latest(fullResets) };
  }
  if (sample.blocked) {
    if (futureResets.length > 0) return { blocked: true, until: earliest(futureResets) };
    const anyReset = windows.some((window) => window.resetsAt !== null);
    return anyReset ? { blocked: false, until: null } : { blocked: true, until: null };
  }
  return { blocked: false, until: null };
}

/** Folga = 100 menos o uso da janela mais apertada. null quando nenhuma janela foi medida. */
export function headroomPercent(sample: UsageSample, now: Date): number | null {
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now);
  const week = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now);
  const worst = Math.max(five ?? -1, week ?? -1);
  return worst < 0 ? null : Math.max(0, FULL_PERCENT - worst);
}

/** Reset futuro mais próximo entre as janelas. */
export function nextReset(sample: UsageSample, now: Date): Date | null {
  const futures = [sample.fiveHourResetsAt, sample.weeklyResetsAt].flatMap((resetsAt) =>
    futureReset(resetsAt, now),
  );
  return futures.length === 0 ? null : earliest(futures);
}

function futureReset(resetsAt: string | null, now: Date): Date[] {
  if (resetsAt === null) return [];
  const date = new Date(resetsAt);
  return date.getTime() > now.getTime() ? [date] : [];
}

function earliest(dates: readonly Date[]): Date {
  return new Date(Math.min(...dates.map((date) => date.getTime())));
}

function latest(dates: readonly Date[]): Date {
  return new Date(Math.max(...dates.map((date) => date.getTime())));
}
