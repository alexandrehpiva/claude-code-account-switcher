import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { type ProcessRequest, type ProcessRunner, UsageSourceError } from "./usage-source.js";

const MAX_OUTPUT_BYTES = 1024 * 1024;
const PRIVATE_DIR_MODE = 0o700;

/** Executa o processo de verdade. A pasta de trabalho é criada (0700) e fica fora de qualquer projeto. */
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
            // Não repassa error.message: pode conter argumentos ou saída do processo.
            reject(new UsageSourceError("o processo do claude falhou ou demorou demais"));
            return;
          }
          resolve(String(stdout));
        },
      );
    });
  },
};
