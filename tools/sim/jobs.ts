// What travels between the parent and the workers: plain JSON, so a job can also be written to a file and replayed.
import type { AlgorithmSpec } from "./algorithms.js";
import type { RunOptions, SimulationMetrics } from "./engine.js";
import type { ScenarioSpec } from "./model.js";

export interface SimJob {
  readonly id: string;
  readonly scenario: ScenarioSpec;
  readonly algorithm: AlgorithmSpec;
  readonly options?: RunOptions;
  /** Test hook: `crash` makes the worker die on the first attempt of this job, to prove the pool survives it. */
  readonly debug?: "crash";
}

export type WorkerRequest = { readonly type: "job"; readonly job: SimJob; readonly attempt: number };
export type WorkerResponse =
  | { readonly type: "ready" }
  | { readonly type: "result"; readonly id: string; readonly metrics: SimulationMetrics }
  | { readonly type: "error"; readonly id: string; readonly message: string };

export interface JobFailure {
  readonly id: string;
  readonly message: string;
  readonly attempts: number;
}

export interface PoolReport {
  readonly results: readonly SimulationMetrics[];
  readonly failures: readonly JobFailure[];
  readonly workers: number;
  readonly wallMs: number;
}
