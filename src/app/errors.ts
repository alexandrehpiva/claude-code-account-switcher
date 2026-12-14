import { ErrorCode, type ErrorCodeName, exitCodeOf } from "../core/error-codes.js";
import { UserFacingError } from "../registry/user-error.js";
import { SwapOutcome } from "../swap/constants.js";
import { SwapRefusalCode, type SwapRefusalCodeName, SwapRefusedError } from "../swap/errors.js";
import type { SwapReport } from "../swap/swapper.js";
import { OUTPUT_VERSION } from "./protocol.js";

/** The text of an unexpected failure. It never carries internal text: it could hold a path or a secret. */
export const UNEXPECTED_MESSAGE =
  "Something unexpected happened. No file was changed beyond what was said above.";

/** Optional structured details of a failure (plain values, never a secret). */
export type ErrorDetail = Readonly<Record<string, unknown>>;

/** A failure with a stable code, raised by the app protocol code itself. The message is for the user and has no secret. */
export class AppError extends Error {
  constructor(
    readonly code: ErrorCodeName,
    message: string,
    readonly detail?: ErrorDetail,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export interface DescribedError {
  readonly code: ErrorCodeName;
  readonly message: string;
  readonly detail?: ErrorDetail;
}

/** The error object of an error envelope. */
export interface ErrorBody {
  readonly code: ErrorCodeName;
  readonly message: string;
  readonly detail?: ErrorDetail;
}

export interface ErrorEnvelope {
  readonly version: typeof OUTPUT_VERSION;
  readonly error: ErrorBody;
}

export function errorEnvelope(described: DescribedError): ErrorEnvelope {
  return {
    version: OUTPUT_VERSION,
    error: {
      code: described.code,
      message: described.message,
      ...(described.detail === undefined ? {} : { detail: described.detail }),
    },
  };
}

const SWAP_REFUSAL_CODES: Readonly<Record<SwapRefusalCodeName, ErrorCodeName>> = {
  [SwapRefusalCode.RecentSlotWrite]: ErrorCode.RecentWrite,
  [SwapRefusalCode.LockBusy]: ErrorCode.Locked,
  [SwapRefusalCode.IncoherentSlot]: ErrorCode.IncoherentSlot,
  [SwapRefusalCode.NoLogin]: ErrorCode.NoLogin,
  [SwapRefusalCode.AccountExists]: ErrorCode.AccountExists,
  [SwapRefusalCode.SameRealAccount]: ErrorCode.SameRealAccount,
  [SwapRefusalCode.IdentityMismatch]: ErrorCode.IdentityMismatch,
  [SwapRefusalCode.ActiveAccount]: ErrorCode.ActiveAccount,
};

/** Turns anything that was thrown into a code and a message that is safe to show. Unknown errors never leak text. */
export function describeError(error: unknown): DescribedError {
  if (error instanceof AppError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.detail === undefined ? {} : { detail: error.detail }),
    };
  }
  if (error instanceof SwapRefusedError) {
    return {
      code: error.code === null ? ErrorCode.SwapRefused : SWAP_REFUSAL_CODES[error.code],
      message: error.message,
    };
  }
  if (error instanceof UserFacingError) {
    return { code: error.code ?? ErrorCode.Failed, message: error.message };
  }
  return { code: ErrorCode.Internal, message: UNEXPECTED_MESSAGE };
}

/** A swap report that did not succeed, as an error (`null` when the outcome is a success). */
export function errorOfSwapReport(report: SwapReport): AppError | null {
  const succeeded = [SwapOutcome.Committed, SwapOutcome.Noop, SwapOutcome.Restored].includes(
    report.outcome as typeof SwapOutcome.Committed,
  );
  if (succeeded) return null;
  const code =
    report.outcome === SwapOutcome.Refused
      ? report.refusalCode === undefined
        ? ErrorCode.SwapRefused
        : SWAP_REFUSAL_CODES[report.refusalCode]
      : ErrorCode.SwapFailed;
  return new AppError(code, report.messages[0] ?? "The swap did not happen.", {
    outcome: report.outcome,
    from: report.from,
    to: report.to,
    journalId: report.journalId,
    messages: report.messages,
  });
}

export interface FailureSink {
  readonly io: { out(text: string): void };
  setExitCode(code: number): void;
}

/** Prints the error envelope on stdout and sets the exit code. Used by every command in `--json` or `--events` mode. */
export function reportFailure(sink: FailureSink, error: unknown, exitCode?: number): void {
  const described = describeError(error);
  sink.io.out(JSON.stringify(errorEnvelope(described)));
  sink.setExitCode(exitCode ?? exitCodeOf(described.code));
}

export interface CommandSink extends FailureSink {
  readonly io: { out(text: string): void; err(text: string): void };
}

/**
 * The failure path of a command that has `--json`. Structured mode prints the error envelope on stdout; the plain
 * mode keeps what the command always did (the message, or `fallback` for an unexpected error, on stderr).
 */
export function failCommand(
  sink: CommandSink,
  structured: boolean,
  error: unknown,
  fallback: string,
  exitCode: number,
): void {
  const known =
    error instanceof UserFacingError || error instanceof AppError || error instanceof SwapRefusedError;
  if (structured) {
    reportFailure(sink, known ? error : new AppError(ErrorCode.Internal, fallback), exitCode);
    return;
  }
  sink.io.err(known ? describeError(error).message : fallback);
  sink.setExitCode(exitCode);
}
