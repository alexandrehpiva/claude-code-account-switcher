// Funções puras da troca inteligente (ADR docs/TROCA-INTELIGENTE.md): plano de saída, projeção,
// nível e ordem de destino, e as frases em português. Sem disco, sem relógio próprio.
import type { AccountClass, AccountId, UsageSample } from "../core/types.js";
import { formatInstantPt } from "../meter/time.js";
import { effectivePercent } from "../meter/usage-math.js";
import type { AutoConfig } from "./auto-config.js";
import {
  DestinationTier,
  type DestinationView,
  type ExitPlan,
  type WorstUsage,
  WorstWindow,
} from "./unattended-decision.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** Posição do nível na ordem de destino (função, não tabela: o módulo e `unattended-decision` se importam). */
function tierRank(tier: DestinationTier): number {
  if (tier === DestinationTier.Harvest) return 0;
  return tier === DestinationTier.BelowThreshold ? 1 : 2;
}

/** Parâmetros do `auto.json` que a troca inteligente lê. */
export type SmartSwapParams = Pick<
  AutoConfig,
  | "thresholdPercent"
  | "nearResetFiveHourMinutes"
  | "nearResetWeekHours"
  | "nearResetCeilingPercent"
  | "minCandidateSlackPercent"
  | "projectionHorizonMinutes"
  | "projectionLookbackMinutes"
  | "harvestWeekHours"
  | "harvestMinSlackPercent"
>;

/** Uma janela medida (5 h ou semana) como a decisão a enxerga. */
export interface WindowReading {
  readonly window: typeof WorstWindow.FiveHour | typeof WorstWindow.Week;
  /** Percentual efetivo (0 se o reset já passou); null = não medida. */
  readonly percent: number | null;
  /** Reset futuro; null = desconhecido ou já passado. */
  readonly resetsAt: Date | null;
}

export function futureResetOf(resetsAt: string | null, now: Date): Date | null {
  if (resetsAt === null) return null;
  const date = new Date(resetsAt);
  return date.getTime() > now.getTime() ? date : null;
}

export function readWindows(sample: UsageSample, now: Date): readonly [WindowReading, WindowReading] {
  return [
    {
      window: WorstWindow.FiveHour,
      percent: effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now),
      resetsAt: futureResetOf(sample.fiveHourResetsAt, now),
    },
    {
      window: WorstWindow.Week,
      percent: effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now),
      resetsAt: futureResetOf(sample.weeklyResetsAt, now),
    },
  ];
}

function readingOf(sample: UsageSample, window: WorstWindow, now: Date): WindowReading | undefined {
  return readWindows(sample, now).find((reading) => reading.window === window);
}

/** Quando a folga de uma conta expira: reset futuro da janela da pior leitura; null = desconhecido. */
export function slackExpiresAt(sample: UsageSample, worst: WorstUsage, now: Date): Date | null {
  return readingOf(sample, worst.window, now)?.resetsAt ?? null;
}

function resetTime(reading: WindowReading): number {
  return reading.resetsAt?.getTime() ?? Number.POSITIVE_INFINITY;
}

/**
 * Janela que prende a ativa: entre as que estão no limiar ou acima, a de reset futuro mais tardio (sem reset
 * conhecido conta como a mais tardia). Sem nenhuma no limiar, a pior janela.
 */
function limitingReading(
  readings: readonly WindowReading[],
  worst: WorstUsage,
  threshold: number,
): WindowReading | undefined {
  const holding = readings.filter((reading) => (reading.percent ?? -1) >= threshold);
  if (holding.length === 0) return readings.find((reading) => reading.window === worst.window);
  return holding.reduce((latest, reading) => (resetTime(reading) >= resetTime(latest) ? reading : latest));
}

/** Pontos (histórico + amostra atual) do mesmo período da janela, dentro do lookback, do mais antigo ao mais novo. */
function projectionPoints(
  window: WindowReading["window"],
  current: UsageSample,
  history: readonly UsageSample[],
  now: Date,
  lookbackMinutes: number,
): readonly { at: number; percent: number }[] {
  const fieldsOf = (sample: UsageSample) =>
    window === WorstWindow.FiveHour
      ? { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt }
      : { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt };
  const resetKey = (resetsAt: string | null): number | null =>
    resetsAt === null ? null : Date.parse(resetsAt);
  const currentKey = resetKey(fieldsOf(current).resetsAt);
  const byInstant = new Map<number, UsageSample>();
  for (const sample of [...history, current]) byInstant.set(Date.parse(sample.measuredAt), sample);
  const since = now.getTime() - lookbackMinutes * MS_PER_MINUTE;
  const points: { at: number; percent: number }[] = [];
  for (const [at, sample] of byInstant) {
    const fields = fieldsOf(sample);
    if (at < since || at > now.getTime()) continue;
    if (fields.percent === null || resetKey(fields.resetsAt) !== currentKey) continue;
    points.push({ at, percent: fields.percent });
  }
  return points.sort((a, b) => a.at - b.at);
}

/** Maior taxa (pontos percentuais por minuto) entre medições consecutivas; piso 0; null = menos de 2 pontos. */
function peakRate(points: readonly { at: number; percent: number }[]): number | null {
  if (points.length < 2) return null;
  let rate = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const next = points[index];
    if (previous === undefined || next === undefined || next.at <= previous.at) continue;
    rate = Math.max(rate, (next.percent - previous.percent) / ((next.at - previous.at) / MS_PER_MINUTE));
  }
  return rate;
}

/**
 * Percentual projetado da ativa no horizonte (sem passar do reset de cada janela), pelo maior ritmo entre
 * medições consecutivas do mesmo período. null = nenhuma janela tem ritmo (sem histórico suficiente).
 */
export function projectPercent(
  sample: UsageSample,
  history: readonly UsageSample[],
  params: SmartSwapParams,
  now: Date,
): number | null {
  let projected: number | null = null;
  for (const reading of readWindows(sample, now)) {
    if (reading.percent === null) continue;
    const rate = peakRate(
      projectionPoints(reading.window, sample, history, now, params.projectionLookbackMinutes),
    );
    if (rate === null) continue;
    const untilReset =
      reading.resetsAt === null ? null : (reading.resetsAt.getTime() - now.getTime()) / MS_PER_MINUTE;
    const minutes = Math.min(params.projectionHorizonMinutes, untilReset ?? params.projectionHorizonMinutes);
    const value = reading.percent + rate * minutes;
    projected = projected === null ? value : Math.max(projected, value);
  }
  return projected;
}

/** Plano de saída da ativa. Ativa bloqueada: janela `blocked`, sai no limiar, sem projeção. */
export function planExit(
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
  history: readonly UsageSample[],
): ExitPlan {
  if (worst.window === WorstWindow.Blocked) {
    return {
      limitingWindow: WorstWindow.Blocked,
      resetAt: null,
      nearReset: false,
      exitAtPercent: params.thresholdPercent,
      projectedPercent: null,
    };
  }
  const limiting = limitingReading(readWindows(sample, now), worst, params.thresholdPercent);
  const resetAt = limiting?.resetsAt ?? null;
  const limitMs =
    limiting?.window === WorstWindow.FiveHour
      ? params.nearResetFiveHourMinutes * MS_PER_MINUTE
      : params.nearResetWeekHours * MS_PER_HOUR;
  const nearReset = resetAt !== null && resetAt.getTime() - now.getTime() <= limitMs;
  return {
    limitingWindow: limiting?.window ?? worst.window,
    resetAt,
    nearReset,
    exitAtPercent: nearReset
      ? Math.max(params.nearResetCeilingPercent, params.thresholdPercent)
      : params.thresholdPercent,
    projectedPercent: projectPercent(sample, history, params, now),
  };
}

/** A projeção estoura a conta (100% ou mais) no horizonte? */
export function projectsOverflow(plan: ExitPlan): boolean {
  return plan.projectedPercent !== null && plan.projectedPercent >= FULL_PERCENT;
}

/** A semana reseta em até `harvestWeekHours` e ainda sobra o mínimo da colheita nela? */
export function weekHarvestable(sample: UsageSample, params: SmartSwapParams, now: Date): boolean {
  const week = readingOf(sample, WorstWindow.Week, now);
  if (week === undefined || week.percent === null || week.resetsAt === null) return false;
  const withinHorizon = week.resetsAt.getTime() - now.getTime() <= params.harvestWeekHours * MS_PER_HOUR;
  return withinHorizon && FULL_PERCENT - week.percent >= params.harvestMinSlackPercent;
}

/** Sobra da semana (100 menos o uso efetivo); null = semana não medida. */
export function weekSlackPercent(sample: UsageSample, now: Date): number | null {
  const percent = readingOf(sample, WorstWindow.Week, now)?.percent ?? null;
  return percent === null ? null : FULL_PERCENT - percent;
}

/** Nível de uma candidata: colheita, abaixo do limiar ou acima. */
export function destinationTier(
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
): DestinationTier {
  const slack = FULL_PERCENT - worst.percent;
  if (weekHarvestable(sample, params, now) && slack >= params.harvestMinSlackPercent)
    return DestinationTier.Harvest;
  return worst.percent < params.thresholdPercent
    ? DestinationTier.BelowThreshold
    : DestinationTier.AboveThreshold;
}

/** Monta a visão de destino de uma candidata (folga, expiração e nível). */
export function destinationOf(
  accountId: AccountId,
  accountClass: AccountClass,
  sample: UsageSample,
  worst: WorstUsage,
  params: SmartSwapParams,
  now: Date,
): DestinationView {
  const tier = destinationTier(sample, worst, params, now);
  const weekReset = readingOf(sample, WorstWindow.Week, now)?.resetsAt ?? null;
  return {
    accountId,
    class: accountClass,
    worst,
    slackPercent: FULL_PERCENT - worst.percent,
    slackExpiresAt: tier === DestinationTier.Harvest ? weekReset : slackExpiresAt(sample, worst, now),
    tier,
  };
}

/** Ordem: nível, folga que expira antes (desconhecida por último), mais folga, classe preferida, id. */
export function compareDestinations(
  preferClass: AccountClass,
): (a: DestinationView, b: DestinationView) => number {
  return (a, b) => {
    if (a.tier !== b.tier) return tierRank(a.tier) - tierRank(b.tier);
    const aExpiry = a.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    const bExpiry = b.slackExpiresAt?.getTime() ?? Number.POSITIVE_INFINITY;
    if (aExpiry !== bExpiry) return aExpiry < bExpiry ? -1 : 1;
    if (a.slackPercent !== b.slackPercent) return b.slackPercent - a.slackPercent;
    const aPreferred = a.class === preferClass;
    const bPreferred = b.class === preferClass;
    if (aPreferred !== bPreferred) return aPreferred ? -1 : 1;
    return a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0;
  };
}

/**
 * Quem recebe o slot: a primeira da ordem em colheita ou abaixo do limiar, ou acima do limiar mas mais leve que
 * a ativa (bloqueada vale 100). Ranking já ordenado.
 */
export function pickDestination(
  ranking: readonly DestinationView[],
  activeWorst: WorstUsage,
): DestinationView | undefined {
  return ranking.find(
    (candidate) =>
      candidate.tier !== DestinationTier.AboveThreshold || candidate.worst.percent < activeWorst.percent,
  );
}

/** A folga da preferida expira antes ou junto da da ativa? (desconhecida na ativa deixa voltar.) */
export function expiresNotAfter(candidate: Date | null, active: Date | null): boolean {
  if (active === null) return true;
  if (candidate === null) return false;
  return candidate.getTime() <= active.getTime();
}

/** Duração em português: "menos de 1 min", "18 min", "6 h", "5 dias". */
export function describeDuration(ms: number): string {
  const minutes = Math.floor(ms / MS_PER_MINUTE);
  if (minutes < 1) return "menos de 1 min";
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min`;
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  if (hours < HOURS_PER_DAY) return `${hours} h`;
  const days = Math.floor(hours / HOURS_PER_DAY);
  return days === 1 ? "1 dia" : `${days} dias`;
}

function windowLabel(window: ExitPlan["limitingWindow"]): string {
  if (window === WorstWindow.FiveHour) return "janela de 5 h";
  if (window === WorstWindow.Week) return "semana";
  return "janela bloqueada";
}

/** "reset da janela de 5 h em 18 min (09/12 11:30)" ou "reset da semana longe (13/12 21:00)". */
function describeReset(plan: ExitPlan, now: Date, zone: string): string {
  const label = windowLabel(plan.limitingWindow);
  if (plan.resetAt === null) return `reset da ${label} desconhecido`;
  const when = formatInstantPt(plan.resetAt, zone);
  if (!plan.nearReset) return `reset da ${label} longe (${when})`;
  return `reset da ${label} em ${describeDuration(plan.resetAt.getTime() - now.getTime())} (${when})`;
}

/** Frase da ativa que segue: "reset ... : sigo nela até 98%" (reset perto) ou "... : saio em 90%" (longe). */
export function describeStay(plan: ExitPlan, now: Date, zone: string): string {
  const verb = plan.nearReset ? "sigo nela até" : "saio em";
  return `${describeReset(plan, now, zone)}: ${verb} ${Math.round(plan.exitAtPercent)}%`;
}

/** Frase da ativa que sai por percentual (limiar ou teto). */
export function describeLeave(plan: ExitPlan, now: Date, zone: string): string {
  if (!plan.nearReset) return describeStay(plan, now, zone);
  return `${describeReset(plan, now, zone)}: chegou ao teto de ${Math.round(plan.exitAtPercent)}%, saio`;
}

/** "no ritmo das últimas medições chega a 101% em 10 min: saio antes de estourar". */
export function describeProjection(plan: ExitPlan, params: SmartSwapParams, now: Date): string {
  const projected = Math.round(plan.projectedPercent ?? 0);
  const untilReset = plan.resetAt === null ? null : plan.resetAt.getTime() - now.getTime();
  const horizonMs = params.projectionHorizonMinutes * MS_PER_MINUTE;
  const minutesMs = untilReset === null ? horizonMs : Math.min(horizonMs, untilReset);
  return `no ritmo das últimas medições chega a ${projected}% em ${describeDuration(minutesMs)}: saio antes de estourar`;
}

/** "Troco para personal: folga de 62% que expira em 5 dias (14/12 21:00)". */
export function describeDestination(
  destination: DestinationView,
  now: Date,
  zone: string,
  lead = "Troco para",
): string {
  const slack = Math.round(destination.slackPercent);
  if (destination.slackExpiresAt === null) {
    return `${lead} ${destination.accountId}: folga de ${slack}%, sem horário de expiração conhecido`;
  }
  const left = describeDuration(destination.slackExpiresAt.getTime() - now.getTime());
  return `${lead} ${destination.accountId}: folga de ${slack}% que expira em ${left} (${formatInstantPt(destination.slackExpiresAt, zone)})`;
}

/** "a conta X tem 6% de sobra na semana, que reseta em 6 h (12/12 21:00): vou gastar a sobra antes que expire". */
export function describeHarvest(
  destination: DestinationView,
  weekSlack: number,
  originId: AccountId,
  now: Date,
  zone: string,
): string {
  const reset = destination.slackExpiresAt;
  const when =
    reset === null
      ? "que reseta em breve"
      : `que reseta em ${describeDuration(reset.getTime() - now.getTime())} (${formatInstantPt(reset, zone)})`;
  return `a conta ${destination.accountId} tem ${Math.round(weekSlack)}% de sobra na semana, ${when}: vou gastar a sobra antes que expire e depois volto para ${originId}`;
}
