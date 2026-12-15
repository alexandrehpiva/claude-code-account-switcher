// A pool of worker processes (not threads: a crash, a hang or an out-of-memory in one run cannot take the others
// down). A job whose worker dies is tried again (up to `maxAttempts`) on a fresh worker; after that it is reported
// as a failure and the sweep goes on with what it has.
import { type ChildProcess, fork } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import type { SimulationMetrics } from "./engine.js";
import type { JobFailure, PoolReport, SimJob, WorkerResponse } from "./jobs.js";

const WORKER_FILE = fileURLToPath(new URL("./worker.ts", import.meta.url));
export const DEFAULT_MAX_ATTEMPTS = 2;
export const DEFAULT_JOB_TIMEOUT_MS = 300_000;
/** Cores left to the rest of the machine by default. */
const RESERVED_CORES = 2;

/** Default worker count: the cores minus two, at least one. */
export function defaultWorkers(): number {
  return Math.max(1, availableParallelism() - RESERVED_CORES);
}

export interface PoolOptions {
  readonly workers?: number;
  readonly maxAttempts?: number;
  readonly jobTimeoutMs?: number;
  /** Called after each finished job (done, total). */
  readonly onProgress?: (done: number, total: number) => void;
}

interface Slot {
  child: ChildProcess;
  ready: boolean;
  job: SimJob | null;
  attempt: number;
  timer: NodeJS.Timeout | null;
}

export function runPool(jobs: readonly SimJob[], options: PoolOptions = {}): Promise<PoolReport> {
  const started = Date.now();
  const workers = Math.max(1, Math.min(options.workers ?? defaultWorkers(), jobs.length || 1));
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const timeoutMs = options.jobTimeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
  const queue: { job: SimJob; attempt: number }[] = jobs.map((job) => ({ job, attempt: 1 }));
  const results: SimulationMetrics[] = [];
  const failures: JobFailure[] = [];
  const slots = new Set<Slot>();
  let settled = 0;

  return new Promise((resolve) => {
    const finishIfDone = (): void => {
      if (settled < jobs.length) return;
      for (const slot of slots) {
        if (slot.timer !== null) clearTimeout(slot.timer);
        slot.child.removeAllListeners();
        slot.child.kill();
      }
      resolve({ results, failures, workers, wallMs: Date.now() - started });
    };
    const settle = (): void => {
      settled += 1;
      options.onProgress?.(settled, jobs.length);
      finishIfDone();
    };
    const fail = (slot: Slot, message: string): void => {
      const job = slot.job;
      const attempt = slot.attempt;
      slot.job = null;
      if (slot.timer !== null) clearTimeout(slot.timer);
      slot.timer = null;
      if (job === null) return;
      if (attempt < maxAttempts) queue.unshift({ job, attempt: attempt + 1 });
      else {
        failures.push({ id: job.id, message, attempts: attempt });
        settle();
      }
    };
    const feed = (slot: Slot): void => {
      if (!slot.ready || slot.job !== null) return;
      const next = queue.shift();
      if (next === undefined) return;
      slot.job = next.job;
      slot.attempt = next.attempt;
      slot.timer = setTimeout(() => {
        const child = slot.child;
        fail(slot, `timed out after ${timeoutMs} ms`);
        child.kill("SIGKILL");
      }, timeoutMs);
      slot.child.send({ type: "job", job: next.job, attempt: next.attempt });
    };
    const spawn = (): void => {
      const child = fork(WORKER_FILE, [], {
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      });
      const slot: Slot = { child, ready: false, job: null, attempt: 0, timer: null };
      slots.add(slot);
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-400);
      });
      child.on("message", (message: WorkerResponse) => {
        if (message.type === "ready") {
          slot.ready = true;
        } else if (slot.job !== null) {
          if (slot.timer !== null) clearTimeout(slot.timer);
          slot.timer = null;
          if (message.type === "result") {
            results.push(message.metrics);
            slot.job = null;
            settle();
          } else {
            fail(slot, message.message);
          }
        }
        feed(slot);
      });
      child.on("exit", (code, signal) => {
        slots.delete(slot);
        fail(slot, `worker ended (${signal ?? `code ${code}`})${stderr === "" ? "" : `: ${stderr.trim()}`}`);
        if (settled < jobs.length) {
          // Replace the dead worker only while there is work left for it.
          if (queue.length > 0) spawn();
        }
        finishIfDone();
      });
      child.on("error", (error) => fail(slot, error.message));
    };
    if (jobs.length === 0) {
      resolve({ results, failures, workers, wallMs: 0 });
      return;
    }
    for (let index = 0; index < workers; index += 1) spawn();
    // Feed idle workers whenever a retry is queued.
    const tick = setInterval(() => {
      for (const slot of slots) feed(slot);
      if (settled >= jobs.length) clearInterval(tick);
    }, 20);
  });
}
