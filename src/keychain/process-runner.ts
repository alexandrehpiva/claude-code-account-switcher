import { spawn } from "node:child_process";

export interface ProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface ProcessRunOptions {
  /** Texto enviado ao stdin do processo. É por aqui que o segredo viaja, nunca por argv. */
  readonly input?: string;
}

/** Porta de execução de processo. Injetável para provar nos testes o que vai em argv e em stdin. */
export interface ProcessRunner {
  run(file: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessResult>;
}

/** Implementação real: spawn sem shell. */
export const nodeProcessRunner: ProcessRunner = {
  run(file, args, options) {
    return new Promise((resolve, reject) => {
      const child = spawn(file, [...args], { stdio: ["pipe", "pipe", "pipe"] });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
      child.on("error", reject);
      child.on("close", (code) => {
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
