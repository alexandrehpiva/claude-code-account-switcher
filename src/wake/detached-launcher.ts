import { spawn } from "node:child_process";

/** A stopped session to resume. */
export interface ResumeRequest {
  readonly sessionId: string;
  readonly cwd: string;
  readonly prompt: string;
}

/** Starts `claude --resume` for a closed session, without waiting for it. */
export interface WakeLauncher {
  /** Resolves once the process was started; rejects when it could not be (for example the folder is gone). */
  resume(request: ResumeRequest): Promise<void>;
}

/** A resumed session is stopped after this long, so a hung `claude -p` cannot linger forever. */
export const RESUME_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * The resumed process outlives `cca`, so nobody is left to enforce a timeout. A tiny node wrapper does it: it runs
 * the program by argv (no shell), closes its stdin, throws the output away (nothing printed, nothing logged) and
 * kills it on timeout. Arguments: program, timeout in ms, then the program's own arguments.
 */
const WRAPPER_SOURCE = `
const [command, timeoutMs, ...args] = process.argv.slice(1);
const child = require("node:child_process").execFile(
  command,
  args,
  { timeout: Number(timeoutMs), killSignal: "SIGTERM", maxBuffer: 1024 * 1024 },
  () => process.exit(0),
);
if (child.stdin) child.stdin.end();
`;

export interface DetachedLauncherOptions {
  /** The `claude` program (a resolved path, or the bare name). */
  readonly claudeCommand: string;
  /** Environment to inherit. Default: this process's. `CLAUDE_CONFIG_DIR` is always removed. */
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Node used for the wrapper. Default: this process's. */
  readonly nodePath?: string;
}

/**
 * Runs `claude --resume <id> -p <prompt>` in the session's folder, detached. The environment is the normal one with
 * `CLAUDE_CONFIG_DIR` removed: the resumed session must use the credential of the slot, which holds the account that
 * `cca` just made active, not a per-folder account the caller happened to be in.
 */
export class DetachedClaudeLauncher implements WakeLauncher {
  constructor(private readonly options: DetachedLauncherOptions) {}

  resume(request: ResumeRequest): Promise<void> {
    const env = { ...(this.options.env ?? process.env) };
    delete env.CLAUDE_CONFIG_DIR;
    return new Promise((resolve, reject) => {
      const child = spawn(
        this.options.nodePath ?? process.execPath,
        [
          "-e",
          WRAPPER_SOURCE,
          "--",
          this.options.claudeCommand,
          String(this.options.timeoutMs ?? RESUME_TIMEOUT_MS),
          "--resume",
          request.sessionId,
          "-p",
          request.prompt,
        ],
        { cwd: request.cwd, env, detached: true, stdio: "ignore" },
      );
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  }
}
