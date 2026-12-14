import { type ReportBucket, tokensOf, type UsageTokensReport } from "./report.js";

const NO_ACCOUNT = "(no account)";

interface Totals {
  responses: number;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
}

function add(map: Map<string, Totals>, key: string, row: ReportBucket): void {
  const totals = map.get(key) ?? { responses: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  totals.responses += row.responses;
  totals.input += row.inputTokens;
  totals.output += row.outputTokens;
  totals.cacheWrite += row.cacheWrite5mTokens + row.cacheWrite1hTokens;
  totals.cacheRead += row.cacheReadTokens;
  map.set(key, totals);
}

function section(title: string, map: Map<string, Totals>): string[] {
  const lines = [title];
  const keys = [...map.keys()].sort();
  const width = Math.max(...keys.map((key) => key.length), 0);
  for (const key of keys) {
    const t = map.get(key);
    if (t === undefined) continue;
    lines.push(
      `  ${key.padEnd(width)}  ${t.responses} responses  in ${t.input}  out ${t.output}  cache write ${t.cacheWrite}  cache read ${t.cacheRead}`,
    );
  }
  return lines;
}

/** Plain-text version of the report: totals by account, by model and by day, then how sure the accounts are. */
export function renderUsageTokens(report: UsageTokensReport): string {
  const byAccount = new Map<string, Totals>();
  const byModel = new Map<string, Totals>();
  const byDay = new Map<string, Totals>();
  for (const row of report.buckets) {
    add(byAccount, row.accountId ?? NO_ACCOUNT, row);
    add(byModel, row.fast ? `${row.model} (fast)` : row.model, row);
    add(byDay, row.day, row);
  }
  const lines = [`Tokens from ${report.from} to ${report.to} (${report.timeZone}), this computer only.`];
  if (report.buckets.length === 0) {
    lines.push("No responses were counted in this period.");
  } else {
    lines.push(
      "",
      ...section("By account", byAccount),
      "",
      ...section("By model", byModel),
      "",
      ...section("By day", byDay),
    );
  }
  const { recorded, timeline, unknown } = report.attribution;
  const total = report.buckets.reduce((sum, row) => sum + tokensOf(row), 0);
  lines.push(
    "",
    `Which account: ${recorded.percent}% measured, ${timeline.percent}% estimated from the swap journal, ${unknown.percent}% unknown (${total} tokens).`,
  );
  if (report.coveredSince !== null) lines.push(`Counted since ${report.coveredSince}.`);
  return lines.join("\n");
}
