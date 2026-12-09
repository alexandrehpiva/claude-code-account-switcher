import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Command failure with a safe message (never forwards the error output, which may contain arguments). */
export class CommandError extends Error {
  /** What the command had already written to stdout (`lsof` exits with 1 when a pid disappears midway). */
  constructor(
    message: string,
    readonly stdout: string,
  ) {
    super(message);
  }
}

/** Port to run a program by argv (no shell), with optional text on stdin. Tests use a fake. */
export interface CommandRunner {
  run(command: string, args: readonly string[], input?: string): Promise<string>;
}

export const realCommandRunner: CommandRunner = {
  run(command, args, input) {
    return new Promise((resolve, reject) => {
      const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "ignore"] });
      let stdout = "";
      let settled = false;
      const finish = (error: CommandError | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error === null) resolve(stdout);
        else reject(error);
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(new CommandError("the command took too long", stdout));
      }, DEFAULT_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
      });
      child.on("error", () => finish(new CommandError("the command could not be run", stdout)));
      child.on("close", (code) =>
        finish(code === 0 ? null : new CommandError(`the command exited with code ${code}`, stdout)),
      );
      child.stdin.on("error", () => undefined);
      child.stdin.end(input ?? "");
    });
  },
};
