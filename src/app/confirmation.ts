import { randomBytes, timingSafeEqual } from "node:crypto";
import { ErrorCode } from "../core/error-codes.js";
import type { ClockPort } from "../core/types.js";
import { type EventStream, type LineSource, MAX_INPUT_LINE_LENGTH, plainText } from "./channel.js";
import { AppError } from "./errors.js";

/**
 * How the owner's consent is obtained. The app decides HOW (today a button in its own window); `cca` only receives
 * an answer bound to the question it asked. A future method (a fingerprint or Windows Hello prompt, for example) is
 * a new value here, accepted for the same `confirm` answer, with no change to the rest of the protocol.
 */
export const ConfirmMethod = { Button: "button" } as const;
export type ConfirmMethodName = (typeof ConfirmMethod)[keyof typeof ConfirmMethod];
export const ACCEPTED_CONFIRM_METHODS: readonly ConfirmMethodName[] = [ConfirmMethod.Button];

/** What the owner is being asked to allow; a stable code per kind, so the app can pick its words and icon. */
export const ConfirmAction = {
  Swap: "swap",
  Undo: "undo",
  AccountAdd: "account-add",
  AccountReplace: "account-replace",
  AccountRemove: "account-remove",
  EnableAutoSwap: "auto-swap-enable",
  GrantPower: "settings-grant",
  PriorityStart: "priority-start",
  /** A program of the owner that will receive every notice (`notify.command`). */
  NotifyCommand: "notify-command",
} as const;
export type ConfirmActionName = (typeof ConfirmAction)[keyof typeof ConfirmAction];

export const DEFAULT_CONFIRM_TIMEOUT_SECONDS = 120;
export const MIN_CONFIRM_TIMEOUT_SECONDS = 5;
export const MAX_CONFIRM_TIMEOUT_SECONDS = 600;
const NONCE_BYTES = 16;
/** Longest summary shown to the owner. Large enough that nothing the owner is asked to allow is cut off. */
export const MAX_SUMMARY_LENGTH = 2000;
const MS_PER_SECOND = 1000;

export interface ConfirmationRequest {
  readonly action: ConfirmActionName;
  /** One sentence in product language saying what will happen ("Switch to the account Work B"). No secret. */
  readonly summary: string;
}

/** The reasons a confirmation fails, in `error.detail.reason`. Stable. */
export const NotConfirmedReason = {
  /** No answer in time. */
  Timeout: "timeout",
  /** Standard input ended before an answer. */
  NoAnswer: "no-answer",
  /** The owner said no. */
  Denied: "denied",
  /** The answer named another request (wrong, repeated or made up nonce). */
  WrongNonce: "wrong-nonce",
  /** The answer came after the request expired. */
  Expired: "expired",
  /** The answer was not a confirm message, or named a method this version does not accept. */
  Invalid: "invalid-answer",
} as const;
export type NotConfirmedReasonName = (typeof NotConfirmedReason)[keyof typeof NotConfirmedReason];

/** What the caller may record about a confirmation that was given: the method only, never the nonce. */
export interface ConfirmationRecord {
  readonly method: ConfirmMethodName;
}

export interface ConfirmerDeps {
  readonly stream: EventStream;
  readonly lines: LineSource;
  readonly clock: ClockPort;
  readonly timeoutMs: number;
  /** Tests only: replaces the random bytes of the nonce. */
  readonly random?: (size: number) => Buffer;
}

function refuse(reason: NotConfirmedReasonName, message: string): AppError {
  return new AppError(ErrorCode.NotConfirmed, message, { reason });
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The confirmation of the app mode (docs/adr/0001-app-confirmation.md). For each sensitive action it:
 *
 * 1. makes a fresh random nonce, valid once and for a short time;
 * 2. emits `confirm-required` with the nonce, the method and what will happen;
 * 3. reads ONE line from standard input and accepts it only if it is a `confirm` message carrying that nonce, an
 *    accepted method and the decision `approve`, before the request expires.
 *
 * Anything else (no answer, a wrong, repeated or expired nonce, a "deny", a malformed line) refuses with
 * `not-confirmed` and the caller has changed nothing, because it asks before it acts. One question is never asked
 * twice: a new nonce is made for every question, and a nonce already answered is refused.
 */
export class AppConfirmer {
  private readonly used = new Set<string>();

  constructor(private readonly deps: ConfirmerDeps) {}

  async confirm(request: ConfirmationRequest): Promise<ConfirmationRecord> {
    const { stream, lines, clock, timeoutMs } = this.deps;
    const nonce = (this.deps.random ?? randomBytes)(NONCE_BYTES).toString("base64url");
    const expiresAt = new Date(clock.now().getTime() + timeoutMs);
    // Whatever the app wrote before this question cannot be an answer to it. Give the reader one turn to move what is
    // already in the pipe into its queue, then throw the queue away. (The nonce is what makes an old line useless;
    // this keeps it from also being read as a refusal.)
    await new Promise<void>((resolve) => setImmediate(resolve));
    lines.drain();
    stream.emit("confirm-required", {
      nonce,
      method: ConfirmMethod.Button,
      action: request.action,
      summary: plainText(request.summary, MAX_SUMMARY_LENGTH),
      expiresAt: expiresAt.toISOString(),
      timeoutSeconds: Math.round(timeoutMs / MS_PER_SECOND),
    });
    const received = await lines.next(timeoutMs);
    if (received.kind === "timeout") {
      throw refuse(
        NotConfirmedReason.Timeout,
        "The confirmation did not arrive in time. Nothing was changed.",
      );
    }
    if (received.kind === "closed") {
      throw refuse(NotConfirmedReason.NoAnswer, "The confirmation channel closed. Nothing was changed.");
    }
    const answer = parseAnswer(received.line);
    if (answer === null) {
      throw refuse(
        NotConfirmedReason.Invalid,
        "The answer was not a valid confirmation. Nothing was changed.",
      );
    }
    if (this.used.has(answer.nonce) || !sameText(answer.nonce, nonce)) {
      throw refuse(
        NotConfirmedReason.WrongNonce,
        "The answer was not for this request. Nothing was changed.",
      );
    }
    this.used.add(nonce);
    if (clock.now().getTime() > expiresAt.getTime()) {
      throw refuse(NotConfirmedReason.Expired, "The confirmation arrived too late. Nothing was changed.");
    }
    if (!(ACCEPTED_CONFIRM_METHODS as readonly string[]).includes(answer.method)) {
      throw refuse(
        NotConfirmedReason.Invalid,
        "That confirmation method is not accepted. Nothing was changed.",
      );
    }
    if (answer.decision !== "approve") {
      throw refuse(NotConfirmedReason.Denied, "The owner did not allow it. Nothing was changed.");
    }
    stream.emit("confirmed", { method: answer.method });
    return { method: answer.method as ConfirmMethodName };
  }
}

interface Answer {
  readonly nonce: string;
  readonly method: string;
  readonly decision: string;
}

/** The answer line: `{"event":"confirm","nonce":"...","method":"button","decision":"approve"|"deny"}`. */
function parseAnswer(line: string): Answer | null {
  if (line.length > MAX_INPUT_LINE_LENGTH) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { event, nonce, method, decision } = value as Record<string, unknown>;
  if (event !== "confirm") return null;
  if (typeof nonce !== "string" || typeof method !== "string" || typeof decision !== "string") return null;
  return { nonce, method, decision };
}
