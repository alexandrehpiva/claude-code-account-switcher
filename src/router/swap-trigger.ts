import { spawn } from "node:child_process";
import type { SwapAttempt, SwapTrigger } from "./interceptor.js";

/** The run is stopped after this long (a swap under a lock normally takes seconds; this is only a safety net). */
const RUN_SAFETY_LIMIT_MS = 4 * 60_000;
const MAX_OUTPUT_CHARS = 2_000_000;
const JSON_START = "\n{\n";

export interface ProcessSwapTriggerDeps {
  readonly nodePath: string;
  /** `dist/cli/main.js` of this same installation. */
  readonly mainScript: string;
  readonly env: NodeJS.ProcessEnv;
}

interface AutoJson {
  readonly outcome?: unknown;
  readonly journalId?: unknown;
  readonly decision?: { readonly action?: unknown; readonly reason?: unknown };
}

/** Reads the `--json` report that `cca auto` prints after its log lines. Anything unexpected becomes "no attempt". */
export function parseAutoReport(stdout: string): SwapAttempt {
  const start = stdout.startsWith("{\n") ? 0 : stdout.indexOf(JSON_START) + 1;
  if (start <= 0 && !stdout.startsWith("{\n")) return { outcome: null, journalId: null, detail: "no report" };
  try {
    const report = JSON.parse(stdout.slice(start)) as AutoJson;
    const decision = report.decision;
    const detail = `${String(decision?.action ?? "?")}/${String(decision?.reason ?? "?")}`;
    return {
      outcome: typeof report.outcome === "string" ? report.outcome : null,
      journalId: typeof report.journalId === "string" ? report.journalId : null,
      detail,
    };
  } catch {
    return { outcome: null, journalId: null, detail: "unreadable report" };
  }
}

/**
 * Runs the swap the way the limit hook does: `cca auto --unattended --apply --limit-hit --json`. It measures fresh,
 * applies the same rule as auto-swap (including the rejections already recorded), swaps with the journal and the
 * locks of always. The router only reads its report. Nothing here sees a credential.
 */
export class ProcessSwapTrigger implements SwapTrigger {
  constructor(private readonly deps: ProcessSwapTriggerDeps) {}

  run(): Promise<SwapAttempt> {
    return new Promise((resolve) => {
      const child = spawn(
        this.deps.nodePath,
        [this.deps.mainScript, "auto", "--unattended", "--apply", "--limit-hit", "--json"],
        { env: this.deps.env, stdio: ["ignore", "pipe", "ignore"] },
      );
      let stdout = "";
      let done = false;
      const finish = (attempt: SwapAttempt): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(attempt);
      };
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        finish({ outcome: null, journalId: null, detail: "the swap run took too long" });
      }, RUN_SAFETY_LIMIT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
      });
      child.on("error", () => finish({ outcome: null, journalId: null, detail: "could not start cca" }));
      child.on("close", () => finish(parseAutoReport(stdout)));
    });
  }
}
