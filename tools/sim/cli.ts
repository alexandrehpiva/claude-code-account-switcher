// `pnpm sim ...`: run one simulation, a parameter sweep in parallel, or rebuild a report from saved results.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type AlgorithmSpec, buildAlgorithm, CAUTIOUS_MODE, MAX_MODE, STANDARD } from "./algorithms.js";
import { runSimulation, type SimulationMetrics } from "./engine.js";
import type { SimJob } from "./jobs.js";
import { defaultWorkers, runPool } from "./pool.js";
import { aggregate, toCsv, toMarkdown } from "./report.js";
import {
  balanceGrid,
  FULL_MATRIX,
  finalGrid,
  modesGrid,
  QUICK_MATRIX,
  scenariosOf,
  standardGrid,
  windowsGrid,
} from "./scenarios.js";

const USAGE = `pnpm sim <command> [options]

Commands
  run     one simulation:   --algorithm <name> --scenario <name> [--seed 1] [--days 14]
                            [--trace-from <minute> --trace-to <minute> --trace-every 15]  (adds account percentages over time)
  sweep   a parallel sweep: --grid standard|modes|windows|balance|final|compare [--matrix quick|full] [--seeds 3] [--days 14]
                            [--workers N] [--out <dir>] [--top 15] [--nice]
  report  rebuild the report: --from <results.jsonl> [--out <dir>]
  list    print the names of the algorithms of a grid: --grid <name>

Everything is offline and deterministic: same seed, same numbers. Nothing touches the Keychain or ~/.claude*.`;

export function gridOf(name: string): AlgorithmSpec[] {
  switch (name) {
    case "standard":
      return standardGrid();
    case "modes":
      return modesGrid();
    case "balance":
      return balanceGrid();
    case "final":
      return finalGrid();
    case "windows":
      return windowsGrid();
    case "compare":
      return [
        STANDARD,
        MAX_MODE,
        CAUTIOUS_MODE,
        ...standardGrid().filter((a) => /week-(15h|expiry-off)/.test(a.name)),
      ];
    default:
      throw new Error(`unknown grid "${name}" (standard, modes, windows, balance, final, compare)`);
  }
}

function seedsOf(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

function readResults(file: string): SimulationMetrics[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as SimulationMetrics);
}

function writeOutputs(
  dir: string,
  title: string,
  results: readonly SimulationMetrics[],
  failures: readonly { id: string; message: string; attempts: number }[],
  workers: number,
  wallMs: number,
  top: number,
): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "results.jsonl"), `${results.map((r) => JSON.stringify(r)).join("\n")}\n`);
  writeFileSync(join(dir, "summary.csv"), toCsv(aggregate(results)));
  writeFileSync(join(dir, "report.md"), toMarkdown({ title, results, failures, workers, wallMs, top }));
}

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: [...rest],
    options: {
      algorithm: { type: "string" },
      scenario: { type: "string" },
      grid: { type: "string", default: "compare" },
      matrix: { type: "string", default: "quick" },
      seed: { type: "string", default: "1" },
      seeds: { type: "string", default: "3" },
      days: { type: "string", default: "14" },
      workers: { type: "string" },
      out: { type: "string", default: "sim-output" },
      from: { type: "string" },
      top: { type: "string", default: "15" },
      nice: { type: "boolean", default: false },
      "trace-from": { type: "string" },
      "trace-to": { type: "string" },
      "trace-every": { type: "string", default: "15" },
    },
    allowPositionals: true,
  });
  const days = Number(values.days);
  if (command === "list") {
    for (const spec of gridOf(values.grid ?? "compare")) process.stdout.write(`${spec.name}\n`);
    return 0;
  }
  if (command === "run") {
    const spec = gridOf("modes")
      .concat(gridOf("standard"), gridOf("balance"), gridOf("final"), gridOf("windows"))
      .find((candidate) => candidate.name === values.algorithm);
    const template = FULL_MATRIX.find((candidate) => candidate.name === values.scenario);
    if (spec === undefined || template === undefined) {
      process.stderr.write(`unknown algorithm or scenario.\n${USAGE}\n`);
      return 2;
    }
    const [scenario] = scenariosOf([template], [Number(values.seed)], days);
    if (scenario === undefined) return 2;
    const trace =
      values["trace-from"] === undefined || values["trace-to"] === undefined
        ? undefined
        : {
            fromMinute: Number(values["trace-from"]),
            toMinute: Number(values["trace-to"]),
            everyMinutes: Number(values["trace-every"]),
          };
    const metrics = runSimulation(scenario, buildAlgorithm(spec), trace === undefined ? {} : { trace });
    process.stdout.write(`${JSON.stringify(metrics, null, 2)}\n`);
    return 0;
  }
  if (command === "sweep") {
    const grid = gridOf(values.grid ?? "compare");
    const matrix = values.matrix === "full" ? FULL_MATRIX : QUICK_MATRIX;
    const scenarios = scenariosOf(matrix, seedsOf(Number(values.seeds)), days);
    const jobs: SimJob[] = grid.flatMap((algorithm) =>
      scenarios.map((scenario) => ({
        id: `${algorithm.name}|${scenario.name}|${scenario.seed}`,
        scenario,
        algorithm,
      })),
    );
    const workers = values.workers === undefined ? defaultWorkers() : Number(values.workers);
    if (values.nice)
      process.stderr.write("tip: start the command with `nice` to leave the machine responsive.\n");
    process.stderr.write(
      `${jobs.length} runs (${grid.length} algorithms x ${scenarios.length} scenarios) on ${workers} workers\n`,
    );
    const report = await runPool(jobs, {
      workers,
      onProgress: (done, total) => {
        if (done % 50 === 0 || done === total) process.stderr.write(`\r${done}/${total}`);
      },
    });
    process.stderr.write("\n");
    writeOutputs(
      values.out ?? "sim-output",
      `Sweep: ${values.grid}`,
      report.results,
      report.failures,
      report.workers,
      report.wallMs,
      Number(values.top),
    );
    process.stdout.write(
      `${report.results.length} results, ${report.failures.length} failures, ${(report.wallMs / 1000).toFixed(0)} s, output in ${values.out}\n`,
    );
    return report.failures.length === 0 ? 0 : 1;
  }
  if (command === "report") {
    if (values.from === undefined) {
      process.stderr.write(`--from is required.\n${USAGE}\n`);
      return 2;
    }
    const results = readResults(values.from);
    writeOutputs(values.out ?? "sim-output", "Report", results, [], 0, 0, Number(values.top));
    process.stdout.write(`report written to ${values.out}\n`);
    return 0;
  }
  process.stderr.write(`${USAGE}\n`);
  return command === undefined ? 0 : 2;
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
