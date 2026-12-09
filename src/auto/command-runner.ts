import { spawn } from "node:child_process";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** Falha de comando com texto seguro (nunca repassa a saída de erro, que pode ter argumentos). */
export class CommandError extends Error {
  /** O que o comando já tinha escrito no stdout (o `lsof` sai com 1 quando um pid some no meio). */
  constructor(
    message: string,
    readonly stdout: string,
  ) {
    super(message);
  }
}

/** Porta para rodar um programa por argv (sem shell), com texto opcional no stdin. Nos testes, um fake. */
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
        finish(new CommandError("o comando demorou demais", stdout));
      }, DEFAULT_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer) => {
        if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString("utf8");
      });
      child.on("error", () => finish(new CommandError("o comando não pôde ser executado", stdout)));
      child.on("close", (code) =>
        finish(code === 0 ? null : new CommandError(`o comando terminou com código ${code}`, stdout)),
      );
      child.stdin.on("error", () => undefined);
      child.stdin.end(input ?? "");
    });
  },
};
