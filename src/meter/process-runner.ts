import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { type ProcessRequest, type ProcessRunner, UsageSourceError } from "./usage-source.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const PRIVATE_DIR_MODE = 0o700;

/** Runs the real process. The working folder is created (0700) and sits outside any project. */
export const realProcessRunner: ProcessRunner = {
  async run(request: ProcessRequest): Promise<string> {
    await mkdir(request.cwd, { recursive: true, mode: PRIVATE_DIR_MODE });
    return new Promise((resolve, reject) => {
      execFile(
        request.command,
        [...request.args],
        { cwd: request.cwd, timeout: request.timeoutMs, maxBuffer: MAX_OUTPUT_BYTES },
        (error, stdout) => {
          if (error) {
            // Does not pass on error.message: it may contain arguments or process output.
            reject(new UsageSourceError("the claude process failed or took too long"));
            return;
          }
          resolve(String(stdout));
        },
      );
    });
  },
};
