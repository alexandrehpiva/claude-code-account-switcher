import type { Readable } from "node:stream";
import { ErrorCode, exitCodeOf } from "../core/error-codes.js";
import type { ClockPort } from "../core/types.js";
import { EventStream, type JsonObject, type LineSource, lineSourceFrom } from "./channel.js";
import {
  AppConfirmer,
  type ConfirmationRecord,
  type ConfirmationRequest,
  DEFAULT_CONFIRM_TIMEOUT_SECONDS,
  MAX_CONFIRM_TIMEOUT_SECONDS,
  MIN_CONFIRM_TIMEOUT_SECONDS,
} from "./confirmation.js";
import { AppError, describeError, errorEnvelope } from "./errors.js";

const JSON_INDENT = 2;
const MS_PER_SECOND = 1000;

/** The options every app-protocol command takes. `--events` is the app mode. */
export interface AppOptions {
  readonly json?: boolean;
  readonly events?: string;
  readonly confirmTimeout?: string;
}

export const EVENTS_FORMAT = "jsonl";

export interface AppRuntime {
  readonly io: { out(text: string): void; err(text: string): void };
  setExitCode(code: number): void;
  readonly clock: ClockPort;
  /** Where the app writes its answers. Default: standard input. */
  readonly input?: Readable;
  /** Tests only: the nonce bytes. */
  readonly random?: (size: number) => Buffer;
  /** Tests only: how long a confirmation waits, overriding `--confirm-timeout`. */
  readonly confirmTimeoutMs?: number;
}

export interface AppSession {
  /** `--json` or `--events jsonl`: the output is machine-readable and errors are envelopes. */
  readonly structured: boolean;
  /** `--events jsonl`: the app mode (event lines on stdout, answers on standard input, confirmation by the app). */
  readonly appMode: boolean;
  emit(event: string, data?: JsonObject): void;
  /** Asks the owner through the app. Only in the app mode; elsewhere it is a programming error and refuses. */
  confirm(request: ConfirmationRequest): Promise<ConfirmationRecord>;
  /** The next line the app sends (for example the login code), with a deadline. */
  lines(): LineSource;
}

function timeoutOf(runtime: AppRuntime, options: AppOptions): number {
  if (runtime.confirmTimeoutMs !== undefined) return runtime.confirmTimeoutMs;
  if (options.confirmTimeout === undefined) return DEFAULT_CONFIRM_TIMEOUT_SECONDS * MS_PER_SECOND;
  const seconds = Number(options.confirmTimeout);
  if (
    !Number.isInteger(seconds) ||
    seconds < MIN_CONFIRM_TIMEOUT_SECONDS ||
    seconds > MAX_CONFIRM_TIMEOUT_SECONDS
  ) {
    throw new AppError(
      ErrorCode.InvalidValue,
      `--confirm-timeout must be a whole number of seconds from ${MIN_CONFIRM_TIMEOUT_SECONDS} to ${MAX_CONFIRM_TIMEOUT_SECONDS}.`,
    );
  }
  return seconds * MS_PER_SECOND;
}

export function isStructured(options: AppOptions): boolean {
  return options.json === true || options.events !== undefined;
}

/**
 * Runs one app-protocol command. In `--events jsonl` it prints event lines and finishes with a `result` event; in
 * `--json` it prints the payload; otherwise it prints `render(payload)`. A failure is the error envelope in the two
 * structured modes (one line, stdout) and the plain message on stderr otherwise, with a non-zero exit code.
 */
export async function runAppCommand<T extends JsonObject>(
  runtime: AppRuntime,
  options: AppOptions,
  work: (app: AppSession) => Promise<T>,
  render: (payload: T) => readonly string[],
): Promise<void> {
  const appMode = options.events === EVENTS_FORMAT;
  const structured = isStructured(options);
  const stream = new EventStream((line) => runtime.io.out(line), runtime.clock);
  let source: LineSource | null = null;
  const lines = (): LineSource => {
    source ??= lineSourceFrom(runtime.input ?? process.stdin);
    return source;
  };
  try {
    if (options.events !== undefined && options.events !== EVENTS_FORMAT) {
      throw new AppError(ErrorCode.InvalidInput, `--events accepts only "${EVENTS_FORMAT}".`);
    }
    const timeoutMs = timeoutOf(runtime, options);
    // The reader exists from the first moment, so what the app wrote before the question is already in its queue
    // when the confirmation throws it away (see `AppConfirmer.confirm`).
    if (appMode) lines();
    let confirmer: AppConfirmer | null = null;
    const app: AppSession = {
      structured,
      appMode,
      emit: (event, data) => {
        if (appMode) stream.emit(event, data);
      },
      confirm: (request) => {
        if (!appMode) {
          return Promise.reject(
            new AppError(
              ErrorCode.InvalidInput,
              "This needs --events jsonl: the confirmation comes from the app.",
            ),
          );
        }
        confirmer ??= new AppConfirmer({
          stream,
          lines: lines(),
          clock: runtime.clock,
          timeoutMs,
          ...(runtime.random === undefined ? {} : { random: runtime.random }),
        });
        return confirmer.confirm(request);
      },
      lines,
    };
    const payload = await work(app);
    if (appMode) stream.emit("result", { result: payload });
    else if (options.json === true) runtime.io.out(JSON.stringify(payload, null, JSON_INDENT));
    else for (const line of render(payload)) runtime.io.out(line);
  } catch (error) {
    const described = describeError(error);
    if (structured) runtime.io.out(JSON.stringify(errorEnvelope(described)));
    else runtime.io.err(described.message);
    runtime.setExitCode(exitCodeOf(described.code));
  } finally {
    (source as LineSource | null)?.close();
  }
}
