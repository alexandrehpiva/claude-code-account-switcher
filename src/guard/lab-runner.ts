import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  /** Tail of the lab output (fictional accounts; never a secret), bounded. */
  readonly tail: string;
}

export interface LabResult {
  readonly ok: boolean;
  readonly steps: readonly LabStepResult[];
}

/** Lab port: runs the tests with fictional accounts against a binary. A fake in tests. */
export interface LabRunner {
  run(binary: ClaudeBinary): Promise<LabResult>;
}

export const LAB_SCRIPTS: readonly { readonly file: string; readonly verdict: string }[] = [
  { file: "lab-auth-status.js", verdict: LAB_AUTH_VERDICT_OK },
  { file: "lab-live-process.js", verdict: LAB_LIVE_VERDICT_OK },
  { file: "lab-keychain-name.js", verdict: LAB_KEYCHAIN_NAME_VERDICT_OK },
];

export function tailOf(output: string): string {
  const lines = output.split("\n").filter((line) => line.trim() !== "");
  return lines.slice(-TAIL_LINES).join("\n").slice(-MAX_DIAGNOSTIC_CHARS);
}

/** Folder with the compiled lab scripts: `<package>/dist/guard/lab`, next to this module once built. */
export const DEFAULT_LAB_DIR = join(dirname(fileURLToPath(import.meta.url)), "lab");

export interface ScriptLabRunnerConfig {
  /** Folder with the compiled lab scripts. Default: `lab/` next to this module. */
  readonly labDir?: string;
  readonly nodePath: string;
  /** Only what the lab needs; the binary under test comes in through `CCA_LAB_CLAUDE_BIN`. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs?: number;
}

/** Runs the compiled lab scripts (`dist/guard/lab/*.js`) with plain node, so it works from an installed package. All three in parallel (own folders and ports). */
export class ScriptLabRunner implements LabRunner {
  constructor(private readonly config: ScriptLabRunnerConfig) {}

  private get labDir(): string {
    return this.config.labDir ?? DEFAULT_LAB_DIR;
  }

  async run(binary: ClaudeBinary): Promise<LabResult> {
    const missing: string[] = [];
    for (const script of LAB_SCRIPTS) {
      try {
        await access(join(this.labDir, script.file));
      } catch {
        missing.push(script.file);
      }
    }
    if (missing.length > 0) {
      return {
        ok: false,
        steps: [
          {
            script: "lab",
            ok: false,
            tail: `lab scripts not found (${missing.join(", ")}); run pnpm build in the repository`,
          },
        ],
      };
    }
    const steps = await Promise.all(
      LAB_SCRIPTS.map((script) => this.runScript(script.file, script.verdict, binary)),
    );
    return { ok: steps.every((step) => step.ok), steps };
  }

  private runScript(file: string, verdict: string, binary: ClaudeBinary): Promise<LabStepResult> {
    const env: Record<string, string> = { [LAB_CLAUDE_BIN_ENV]: binary.path };
    for (const key of ["PATH", "HOME", "TMPDIR"]) {
      const value = this.config.baseEnv[key];
      if (value !== undefined) env[key] = value;
    }
    return new Promise((resolve) => {
      const child = spawn(this.config.nodePath, [join(this.labDir, file)], {
        cwd: this.labDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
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
        finish(false, "the lab took too long and was interrupted");
      }, this.config.timeoutMs ?? LAB_TIMEOUT_MS);
      const collect = (chunk: Buffer): void => {
        output += chunk.toString("utf8");
      };
      child.stdout.on("data", collect);
      child.stderr.on("data", collect);
      child.on("error", () => finish(false, "the lab could not be run"));
      child.on("close", (code) => finish(code === 0 && output.includes(verdict)));
    });
  }
}
