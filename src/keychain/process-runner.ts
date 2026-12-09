import { spawn } from "node:child_process";
import { basename } from "node:path";
import { KeychainError } from "./errors.js";

/** A `security` call that takes longer than this is hung (a locked or prompting Keychain): it is killed. */
export const DEFAULT_PROCESS_TIMEOUT_MS = 20_000;

/** The process did not finish in time and was killed (SIGKILL). The message names the program, never its input. */
export class ProcessTimeoutError extends KeychainError {
  constructor(file: string, timeoutMs: number) {
    super(`${basename(file)} did not finish within ${timeoutMs / 1000} s and was killed`);
    this.name = "ProcessTimeoutError";
  }
}

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcessRunOptions {
  /** Text sent to the process's stdin. This is how the secret travels, never through argv. */
  readonly input?: string;
  /** Overrides the runner's timeout for this call. */
  readonly timeoutMs?: number;
}

/** Process execution port. Injectable so tests can prove what goes in argv and in stdin. */
export interface ProcessRunner {
  run(file: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessResult>;
}

/** Real implementation: spawn without a shell, with a timeout that kills a hung child. */
export function createNodeProcessRunner(
  defaultTimeoutMs: number = DEFAULT_PROCESS_TIMEOUT_MS,
): ProcessRunner {
  return {
    run(file, args, options) {
      const timeoutMs = options?.timeoutMs ?? defaultTimeoutMs;
      return new Promise((resolve, reject) => {
        const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"] });
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new ProcessTimeoutError(file, timeoutMs));
        }, timeoutMs);
        child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
        child.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({
            exitCode: code ?? -1,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8"),
          });
        });
        child.stdin.on("error", () => {});
        child.stdin.end(options?.input ?? "");
      });
    },
  };
}

export const nodeProcessRunner: ProcessRunner = createNodeProcessRunner();
