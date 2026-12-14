import { spawn } from "node:child_process";
import { ErrorCode } from "../core/error-codes.js";
import type { LoginProcessRunner } from "../swap/vault-login.js";
import type { JsonObject, LineSource } from "./channel.js";
import { AppError } from "./errors.js";

/**
 * [not verified live] How `claude auth login` behaves without a terminal. What is known from its `--help` is its
 * options (`--email`, `--sso`, `--claudeai`, `--console`). What is ASSUMED here, and must be confirmed with one real
 * login before relying on it:
 *
 * - it prints the sign-in address (an `https://` token) on standard output or standard error;
 * - it may open the browser itself (then the app's `browser-url` is a second way to the same page);
 * - it may ask for a code, and reads it from standard input when it does; if it never asks, the code the app
 *   forwards is simply never read, and the login ends by itself when the browser page finishes.
 *
 * Everything below talks to the process through `LoginSpawner`, so tests run it against a simulation.
 */

export interface LoginRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** A started login process, as the driver sees it. */
export interface LoginChild {
  /** Text the process prints (standard output and standard error together). */
  onOutput(listener: (text: string) => void): void;
  /** Sends one line to the process's standard input. */
  writeLine(text: string): void;
  kill(): void;
  /** The exit code; `START_FAILED` when the process could not be started at all. */
  readonly exit: Promise<number>;
}
export type LoginSpawner = (request: LoginRequest) => LoginChild;

export const START_FAILED = -1;
const MAX_CODE_LENGTH = 256;
const MAX_URL_LENGTH = 4096;
const MAX_PENDING_TEXT = 8192;
const TRAILING_PUNCTUATION = ".,;:)]}>'\"";
const LEADING_PUNCTUATION = "([{<'\"";

/** How long a login process gets to stop after SIGTERM before the whole group is killed. */
export const DEFAULT_KILL_GRACE_MS = 3000;

/**
 * The real spawner: a pipe for each of the three standard streams (the process has no terminal). The process leads
 * a process group of its own, so that stopping it stops everything it started (a browser helper, a shell), and a
 * process that ignores SIGTERM is killed after `killGraceMs`. Without this, a login whose `cca` was stopped would be
 * left running, holding its folder.
 */
export function createNodeLoginSpawner(options: { killGraceMs?: number } = {}): LoginSpawner {
  const grace = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  return (request) => {
    const listeners: ((text: string) => void)[] = [];
    const child = spawn(request.command, [...request.args], {
      cwd: request.cwd,
      env: { ...request.env },
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        for (const listener of listeners) listener(chunk);
      });
    }
    child.stdin.on("error", () => undefined);
    let escalation: NodeJS.Timeout | null = null;
    const exit = new Promise<number>((resolveExit) => {
      child.on("error", () => resolveExit(START_FAILED));
      child.on("close", (code) => {
        if (escalation !== null) clearTimeout(escalation);
        resolveExit(code ?? 1);
      });
    });
    const signalGroup = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // Already gone.
        }
      }
    };
    return {
      onOutput: (listener) => {
        listeners.push(listener);
      },
      writeLine: (text) => {
        child.stdin.write(`${text}\n`);
      },
      kill: () => {
        signalGroup("SIGTERM");
        escalation ??= setTimeout(() => signalGroup("SIGKILL"), grace);
        escalation.unref();
      },
      exit,
    };
  };
}

export const nodeLoginSpawner: LoginSpawner = createNodeLoginSpawner();

function isWhitespace(char: string): boolean {
  return char === " " || char === "\n" || char === "\r" || char === "\t";
}

/** Index of the last whitespace character in `text`, or -1. */
function lastWhitespace(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (isWhitespace(text.charAt(index))) return index;
  }
  return -1;
}

/** Splits on whitespace, dropping empty pieces. */
function tokensOf(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  for (const char of text) {
    if (isWhitespace(char)) {
      if (current !== "") tokens.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

/** The sign-in addresses in a piece of output: whitespace-separated tokens that parse as `https://` URLs. */
export function urlsIn(text: string): string[] {
  const found: string[] = [];
  for (const token of tokensOf(text)) {
    let candidate = token;
    while (candidate.length > 0 && LEADING_PUNCTUATION.includes(candidate.charAt(0))) {
      candidate = candidate.slice(1);
    }
    while (candidate.length > 0 && TRAILING_PUNCTUATION.includes(candidate.slice(-1))) {
      candidate = candidate.slice(0, -1);
    }
    if (!candidate.startsWith("https://") || candidate.length > MAX_URL_LENGTH) continue;
    try {
      const url = new URL(candidate);
      if (url.protocol === "https:" && url.hostname !== "") found.push(candidate);
    } catch {
      // Not an address.
    }
  }
  return found;
}

export interface AppLoginRunnerOptions {
  readonly spawner: LoginSpawner;
  readonly lines: LineSource;
  readonly emit: (event: string, data?: JsonObject) => void;
  /** `vault` or `measurement`: which of the two logins this is. */
  readonly purpose: string;
  /** How long the whole login may take. */
  readonly timeoutMs: number;
  /** How often the app's messages are looked at while the process runs. */
  readonly pollMs?: number;
  /** Aborted when `cca` is told to stop (SIGTERM, SIGINT, SIGHUP): the login is stopped and cleaned up. */
  readonly abort?: AbortSignal;
}

const DEFAULT_POLL_MS = 200;

/** Whether `value` is a code the app may forward to the login: one line, printable, short. */
export function isForwardableCode(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_CODE_LENGTH) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return false;
  }
  return value.trim() === value;
}

/**
 * Runs `claude auth login` with the three standard streams piped, tells the app the sign-in address as soon as it
 * appears (`browser-url`), says a code may be needed (`code-required`), forwards the code the app sends, and stops
 * when the app cancels, goes away or the time runs out. The code is never printed, logged or put in an error. The
 * app never sees or sends a password: the person signs in in the browser.
 */
export class AppLoginRunner implements LoginProcessRunner {
  constructor(private readonly options: AppLoginRunnerOptions) {}

  async run(request: LoginRequest): Promise<number> {
    const { spawner, lines, emit, purpose, timeoutMs } = this.options;
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS;
    const aborted = (): boolean => this.options.abort?.aborted === true;
    if (aborted()) {
      throw new AppError(ErrorCode.LoginCancelled, "The sign-in was cancelled. Nothing was stored.");
    }
    const child = spawner(request);
    const seen = new Set<string>();
    let pending = "";
    let codeAsked = false;
    const announce = (text: string): void => {
      for (const url of urlsIn(text)) {
        if (seen.has(url)) continue;
        seen.add(url);
        emit("browser-url", { purpose, url });
        if (!codeAsked) {
          codeAsked = true;
          emit("code-required", { purpose, optional: true });
        }
      }
    };
    child.onOutput((chunk) => {
      pending += chunk;
      const end = lastWhitespace(pending);
      if (end === -1) {
        if (pending.length > MAX_PENDING_TEXT) pending = pending.slice(-MAX_PENDING_TEXT);
        return;
      }
      announce(pending.slice(0, end));
      pending = pending.slice(end).slice(-MAX_PENDING_TEXT);
    });
    let exitCode: number | null = null;
    void child.exit.then((code) => {
      exitCode = code;
    });
    let timedOut = false;
    let cancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    try {
      while (exitCode === null) {
        if (aborted()) {
          cancelled = true;
          child.kill();
          break;
        }
        const received = await lines.next(poll);
        if (received.kind === "closed") {
          cancelled = true;
          child.kill();
          break;
        }
        if (received.kind === "line") {
          const message = parseMessage(received.line);
          if (message?.event === "cancel") {
            cancelled = true;
            child.kill();
            break;
          }
          if (message?.event === "code" && isForwardableCode(message.value)) {
            child.writeLine(message.value);
            emit("code-received", { purpose });
          }
        }
      }
      const code = await child.exit;
      announce(pending);
      if (timedOut)
        throw new AppError(
          ErrorCode.LoginTimeout,
          "The sign-in took too long and was stopped. Nothing was stored.",
        );
      if (cancelled)
        throw new AppError(ErrorCode.LoginCancelled, "The sign-in was cancelled. Nothing was stored.");
      if (code === START_FAILED) {
        throw new AppError(
          ErrorCode.LoginFailed,
          "Could not start the claude login. Is Claude Code installed and on the PATH? Nothing was stored.",
        );
      }
      return code;
    } finally {
      clearTimeout(timer);
    }
  }
}

function parseMessage(line: string): { event?: unknown; value?: unknown } | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null
      ? (value as { event?: unknown; value?: unknown })
      : null;
  } catch {
    return null;
  }
}
