import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import type { ClaudeBinary } from "./binaries.js";
import { MAX_DIAGNOSTIC_CHARS } from "./constants.js";
import {
  LAB_AUTH_VERDICT_OK,
  LAB_CLAUDE_BIN_ENV,
  LAB_KEYCHAIN_NAME_VERDICT_OK,
  LAB_LIVE_VERDICT_OK,
} from "./lab-contract.js";

const LAB_TIMEOUT_MS = 5 * 60_000;
const TAIL_LINES = 10;

export interface LabStepResult {
  readonly script: string;
  readonly ok: boolean;
  /** Fim da saída do laboratório (contas fictícias; nunca segredo), limitado. */
  readonly tail: string;
}

export interface LabResult {
  readonly ok: boolean;
  readonly steps: readonly LabStepResult[];
}

/** Porta do laboratório: roda os testes com contas fictícias contra um binário. Nos testes, um fake. */
export interface LabRunner {
  run(binary: ClaudeBinary): Promise<LabResult>;
}

export const LAB_SCRIPTS: readonly { readonly file: string; readonly verdict: string }[] = [
  { file: "lab-auth-status.ts", verdict: LAB_AUTH_VERDICT_OK },
  { file: "lab-live-process.ts", verdict: LAB_LIVE_VERDICT_OK },
  { file: "lab-keychain-name.ts", verdict: LAB_KEYCHAIN_NAME_VERDICT_OK },
];

export function tailOf(output: string): string {
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  return lines.slice(-TAIL_LINES).join("\n").slice(-MAX_DIAGNOSTIC_CHARS);
}

export interface ScriptLabRunnerConfig {
  readonly repoRoot: string;
  readonly nodePath: string;
  /** Só o que o laboratório precisa; o binário sob teste entra por `CCA_LAB_CLAUDE_BIN`. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

/** Roda `docs/lab/swap/*.ts` com o `tsx` do repositório. Os três em paralelo (pastas e portas próprias). */
export class ScriptLabRunner implements LabRunner {
  constructor(private readonly config: ScriptLabRunnerConfig) {}

  async run(binary: ClaudeBinary): Promise<LabResult> {
    const tsx = join(this.config.repoRoot, "node_modules", "tsx", "dist", "cli.mjs");
    try {
      await access(tsx);
    } catch {
      return {
        ok: false,
        steps: [{ script: "tsx", ok: false, tail: "tsx não encontrado; rode pnpm install no repositório" }],
      };
    }
    const steps = await Promise.all(
      LAB_SCRIPTS.map((script) => this.runScript(tsx, script.file, script.verdict, binary)),
    );
    return { ok: steps.every((step) => step.ok), steps };
  }

  private runScript(
    tsx: string,
    file: string,
    verdict: string,
    binary: ClaudeBinary,
  ): Promise<LabStepResult> {
    const env: Record<string, string> = { [LAB_CLAUDE_BIN_ENV]: binary.path };
    for (const key of ["PATH", "HOME", "TMPDIR"]) {
      const value = this.config.baseEnv[key];
      if (value !== undefined) env[key] = value;
    }
    return new Promise((resolve) => {
      const child = spawn(
        this.config.nodePath,
        [tsx, join(this.config.repoRoot, "docs", "lab", "swap", file)],
        {
          cwd: this.config.repoRoot,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let output = "";
      let settled = false;
      const finish = (ok: boolean, extra = ""): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ script: file, ok, tail: tailOf(`${output}\n${extra}`) });
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(false, "o laboratório demorou demais e foi interrompido");
      }, this.config.timeoutMs ?? LAB_TIMEOUT_MS);
      const collect = (chunk: Buffer): void => {
        output += chunk.toString("utf8");
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", () => finish(false, "o laboratório não pôde ser executado"));
      child.on("close", (code) => finish(code === 0 && output.includes(verdict)));
    });
  }
}
