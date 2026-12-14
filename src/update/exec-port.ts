import { execFile } from "node:child_process";

const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export interface ExecOptions {
  readonly cwd?: string;
  readonly timeoutMs: number;
}

/** A program that did not finish well. The message never carries the program's output or arguments. */
export class ExecError extends Error {
  constructor(
    message: string,
    readonly exitCode: number | null,
  ) {
    super(message);
  }
}

/** Port to run a program by argv (no shell). Tests use a fake or a real `git` on temporary repositories. */
export interface ExecPort {
  run(command: string, args: readonly string[], options: ExecOptions): Promise<string>;
}

/**
 * Git must never ask for a password or run a helper from a repository address: prompts are off and only the
 * transports that make sense for a public repository are allowed (`ext::` and friends are not).
 */
const SAFE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ALLOW_PROTOCOL: "file:https:ssh",
  CI: "true",
};

export const realExecPort: ExecPort = {
  run(command, args, options) {
    return new Promise((resolve, reject) => {
      execFile(
        command,
        [...args],
        {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          timeout: options.timeoutMs,
          maxBuffer: MAX_OUTPUT_BYTES,
          env: { ...process.env, ...SAFE_ENV },
        },
        (error, stdout) => {
          if (error === null) {
            resolve(String(stdout));
            return;
          }
          const code = typeof error.code === "number" ? error.code : null;
          const why =
            error.killed === true ? "timed out" : error.code === "ENOENT" ? "was not found" : "failed";
          reject(new ExecError(`${command} ${why}`, code));
        },
      );
    });
  },
};
