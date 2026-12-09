import { spawn } from "node:child_process";
import { constants } from "node:os";
import { EXIT_COMMAND_NOT_FOUND, EXIT_SIGNAL_BASE } from "./constants.js";
import { LauncherError } from "./errors.js";
import type { ProcessRequest, ProcessRunner } from "./ports.js";

/** Runs the command with inherited stdio. Termination signals are forwarded to the child; Ctrl-C reaches it through the terminal. */
export class NodeProcessRunner implements ProcessRunner {
  run(request: ProcessRequest): Promise<number> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...request.env },
        stdio: "inherit",
      });
      const forward = (signal: NodeJS.Signals) => () => {
        child.kill(signal);
      };
      const onTerm = forward("SIGTERM");
      const onHup = forward("SIGHUP");
      const ignoreInterrupt = () => {};
      process.on("SIGTERM", onTerm);
      process.on("SIGHUP", onHup);
      process.on("SIGINT", ignoreInterrupt);
      const cleanup = () => {
        process.off("SIGTERM", onTerm);
        process.off("SIGHUP", onHup);
        process.off("SIGINT", ignoreInterrupt);
      };
      child.once("error", (error: NodeJS.ErrnoException) => {
        cleanup();
        if (error.code === "ENOENT") {
          reject(new LauncherError(`Command not found: ${request.command}`, EXIT_COMMAND_NOT_FOUND));
          return;
        }
        reject(error);
      });
      child.once("close", (code, signal) => {
        cleanup();
        if (code !== null) {
          resolvePromise(code);
          return;
        }
        const signalNumber = signal === null ? undefined : constants.signals[signal];
        resolvePromise(EXIT_SIGNAL_BASE + (signalNumber ?? 0));
      });
    });
  }
}
