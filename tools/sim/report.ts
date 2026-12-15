// Aggregation of the results of a sweep: one row per algorithm (mean over scenarios and seeds), a CSV and a short
// Markdown report. Pure: it only reads the metrics it is given.
import type { SimulationMetrics } from "./engine.js";

/** Weights of the single cost number (lower is better). Documented in the README; the raw columns are always kept. */
export const COST_WEIGHTS = {
  stalledMinutesPerDay: 1,
  blockEventsPerDay: 30,
  swapsPerDay: 1,
  weekSpread: 0.25,
} as const;

export interface AlgorithmRow {
  readonly algorithm: string;
  readonly runs: number;
  readonly stalledMinutesPerDay: number;
  readonly blockEventsPerDay: number;
  readonly fiveHourFullMinutesPerDay: number;
  readonly weekFullMinutesPerDay: number;
  readonly unservedPercent: number;
  readonly swapsPerDay: number;
  readonly weekSpread: number;
  readonly worstSpread: number;
  readonly consumptionSpread: number;
  readonly weekLeftoverPercent: number;
  readonly utilizationPercent: number;
  readonly meanSlotHeadroom: number;
  readonly p05SlotHeadroom: number;
  readonly minSlotHeadroom: number;
  readonly meanMinHeadroom: number;
  readonly cost: number;
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function costOf(row: Omit<AlgorithmRow, "cost">): number {
  return (
    COST_WEIGHTS.stalledMinutesPerDay * row.stalledMinutesPerDay +
    COST_WEIGHTS.blockEventsPerDay * row.blockEventsPerDay +
    COST_WEIGHTS.swapsPerDay * row.swapsPerDay +
    COST_WEIGHTS.weekSpread * row.weekSpread
  );
}

export function aggregate(results: readonly SimulationMetrics[]): AlgorithmRow[] {
  const byAlgorithm = new Map<string, SimulationMetrics[]>();
  for (const result of results)
    byAlgorithm.set(result.algorithm, [...(byAlgorithm.get(result.algorithm) ?? []), result]);
  const rows: AlgorithmRow[] = [];
  for (const [algorithm, runs] of byAlgorithm) {
    const perDay = (pick: (run: SimulationMetrics) => number): number =>
      mean(runs.map((run) => pick(run) / run.days));
    const base = {
      algorithm,
      runs: runs.length,
      stalledMinutesPerDay: perDay((run) => run.stalledMinutes),
      blockEventsPerDay: perDay((run) => run.blockEvents),
      fiveHourFullMinutesPerDay: perDay((run) => run.fiveHourFullMinutes),
      weekFullMinutesPerDay: perDay((run) => run.weekFullMinutes),
      unservedPercent: 100 * mean(runs.map((run) => run.unservedShare)),
      swapsPerDay: mean(runs.map((run) => run.swapsPerDay)),
      weekSpread: mean(runs.map((run) => run.weekSpread)),
      worstSpread: mean(runs.map((run) => run.worstSpread)),
      consumptionSpread: mean(runs.map((run) => run.consumptionSpread)),
      weekLeftoverPercent: mean(runs.map((run) => run.weekLeftoverPercent)),
      utilizationPercent: 100 * mean(runs.map((run) => run.utilization)),
      meanSlotHeadroom: mean(runs.map((run) => run.meanSlotHeadroom)),
      p05SlotHeadroom: mean(runs.map((run) => run.p05SlotHeadroom)),
      minSlotHeadroom: mean(runs.map((run) => run.minSlotHeadroom)),
      meanMinHeadroom: mean(runs.map((run) => run.meanMinHeadroom)),
    };
    rows.push({ ...base, cost: costOf(base) });
  }
  return rows.sort((a, b) => a.cost - b.cost || a.algorithm.localeCompare(b.algorithm));
}

const COLUMNS: readonly (keyof AlgorithmRow)[] = [
  "algorithm",
  "runs",
  "cost",
  "stalledMinutesPerDay",
  "blockEventsPerDay",
  "fiveHourFullMinutesPerDay",
  "weekFullMinutesPerDay",
  "unservedPercent",
  "swapsPerDay",
  "weekSpread",
  "worstSpread",
  "consumptionSpread",
  "weekLeftoverPercent",
  "utilizationPercent",
  "meanSlotHeadroom",
  "p05SlotHeadroom",
  "minSlotHeadroom",
  "meanMinHeadroom",
];

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

export function toCsv(rows: readonly AlgorithmRow[]): string {
  const lines = rows.map((row) =>
    COLUMNS.map((column) => {
      const value = row[column];
      return typeof value === "number" ? String(round(value)) : value;
    }).join(","),
  );
  return `${COLUMNS.join(",")}\n${lines.join("\n")}\n`;
}

/** Per scenario, the same aggregation, for the detail section of the report. */
export function aggregateByScenario(results: readonly SimulationMetrics[]): Map<string, AlgorithmRow[]> {
  const names = [...new Set(results.map((result) => result.scenario))].sort();
  return new Map(
    names.map((name) => [name, aggregate(results.filter((result) => result.scenario === name))]),
  );
}

function table(rows: readonly AlgorithmRow[], limit: number): string {
  const header =
    "| algorithm | cost | stalled min/day | blocks/day | swaps/day | week spread | week leftover % | slot headroom (mean / p05) |";
  const rule = "|---|---:|---:|---:|---:|---:|---:|---:|";
  const body = rows
    .slice(0, limit)
    .map(
      (row) =>
        `| ${row.algorithm} | ${round(row.cost).toFixed(1)} | ${row.stalledMinutesPerDay.toFixed(2)} | ${row.blockEventsPerDay.toFixed(3)} | ${row.swapsPerDay.toFixed(1)} | ${row.weekSpread.toFixed(1)} | ${row.weekLeftoverPercent.toFixed(1)} | ${row.meanSlotHeadroom.toFixed(0)} / ${row.p05SlotHeadroom.toFixed(0)} |`,
    );
  return [header, rule, ...body].join("\n");
}

export interface ReportInput {
  readonly title: string;
  readonly results: readonly SimulationMetrics[];
  readonly failures: readonly { id: string; message: string; attempts: number }[];
  readonly workers: number;
  readonly wallMs: number;
  readonly top?: number;
}

/** A short Markdown report: the ranking, the per-scenario winners and the failures, with the synthetic-data caveat. */
export function toMarkdown(input: ReportInput): string {
  const rows = aggregate(input.results);
  const scenarios = aggregateByScenario(input.results);
  const top = input.top ?? 15;
  const seeds = [...new Set(input.results.map((result) => result.seed))].sort((a, b) => a - b);
  const lines = [
    `# ${input.title}`,
    "",
    "All numbers come from synthetic loads on fictitious accounts. They calibrate the algorithms against each other; they are not measurements of real accounts.",
    "",
    `- runs: ${input.results.length} (${rows.length} algorithms, ${scenarios.size} scenarios, seeds ${seeds.join(", ")})`,
    `- workers: ${input.workers}, wall time: ${(input.wallMs / 1000).toFixed(0)} s`,
    `- cost = ${COST_WEIGHTS.stalledMinutesPerDay} x stalled minutes/day + ${COST_WEIGHTS.blockEventsPerDay} x blocks/day + ${COST_WEIGHTS.swapsPerDay} x swaps/day + ${COST_WEIGHTS.weekSpread} x week spread (lower is better)`,
    "",
    `## Ranking (top ${Math.min(top, rows.length)} of ${rows.length})`,
    "",
    table(rows, top),
    "",
    "## Best per scenario",
    "",
    ...[...scenarios].map(([name, list]) => {
      const best = list[0];
      return best === undefined
        ? `- ${name}: no result`
        : `- ${name}: ${best.algorithm} (cost ${best.cost.toFixed(1)})`;
    }),
    "",
  ];
  if (input.failures.length > 0) {
    lines.push(
      "## Failed jobs",
      "",
      ...input.failures.map((f) => `- ${f.id}: ${f.message} (${f.attempts} attempts)`),
      "",
    );
  }
  return lines.join("\n");
}
