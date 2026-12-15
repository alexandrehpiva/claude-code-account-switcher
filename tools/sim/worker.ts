// A worker process: receives jobs from the parent, runs them with the real decision of cca and answers with metrics.
// Started by `pool.ts` (never by hand). It reads and writes nothing but the messages.
import { buildAlgorithm } from "./algorithms.js";
import { runSimulation } from "./engine.js";
import type { WorkerRequest, WorkerResponse } from "./jobs.js";

function send(message: WorkerResponse): void {
  process.send?.(message);
}

process.on("message", (request: WorkerRequest) => {
  const { job, attempt } = request;
  if (job.debug === "crash" && attempt === 1) process.exit(1);
  try {
    const metrics = runSimulation(job.scenario, buildAlgorithm(job.algorithm), job.options);
    send({ type: "result", id: job.id, metrics });
  } catch (error) {
    send({ type: "error", id: job.id, message: error instanceof Error ? error.message : String(error) });
  }
});

send({ type: "ready" });
