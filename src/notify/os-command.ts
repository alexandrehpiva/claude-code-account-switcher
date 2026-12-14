import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 64 * 1024;

export interface OsCommandResult {
  readonly stdout: string;
  /** null = the process was killed or never started. */
  readonly exitCode: number | null;
  /** The hard timeout expired and the process was killed. */
  readonly timedOut: boolean;
}

/**
 * Port to run a desktop program by argv (no shell) with text on stdin. It never rejects: a program that is missing,
 * fails or hangs becomes a result, so a notification can never break or block the caller. The process is killed
 * when `timeoutMs` passes.
 */
export interface OsCommandRunner {
  run(
    command: string,
    args: readonly string[],
    options: { input?: string; timeoutMs: number },
  ): Promise<OsCommandResult>;
}

export const realOsCommandRunner: OsCommandRunner = {
  run(command, args, options) {
    return new Promise((resolve) => {
      let stdout = "";
      let settled = false;
      let timedOut = false;
      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ stdout, exitCode, timedOut });
      };
      const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "ignore"] });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
        finish(null);
      }, options.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
      });
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code));
      child.stdin.on("error", () => undefined);
      child.stdin.end(options.input ?? "");
    });
  },
};
