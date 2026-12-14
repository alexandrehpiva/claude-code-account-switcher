/**
 * Stable error codes of the app protocol (docs/APP-PROTOCOL.md, "Error codes"). A code never changes meaning and
 * is never removed; new ones are added. Code is attached where the error is raised: it is never worked out from
 * the text of a message.
 */
export const ErrorCode = {
  /** Something wrote the default login a few seconds ago (an open session renewing its token): retry soon. */
  RecentWrite: "recent-write",
  /** Another swap holds the exclusive lock: retry soon. */
  Locked: "locked",
  /** The default login holds a credential without identity (or the reverse): the swap refused before touching it. */
  IncoherentSlot: "incoherent-slot",
  /** The confirmation did not arrive, was denied, was wrong, repeated or too late. Nothing was changed. */
  NotConfirmed: "not-confirmed",
  /** A terminal command on the real login needs `--live`. */
  LiveRequired: "live-required",
  /** A terminal command on the real login needs an interactive terminal with the owner present. */
  NotInteractive: "not-interactive",
  UnknownAccount: "unknown-account",
  /** The account id is already registered (use `--replace` to redo its login). */
  AccountExists: "account-exists",
  /** The id's measurement-login name (`<id>-measure`) is already used by another account that cca did not make. */
  IdConflict: "id-conflict",
  /** The login is the same real account as another registered one. */
  SameRealAccount: "same-real-account",
  /** The account has no stored login (not in the vault, or a folder without a login). */
  NoLogin: "no-login",
  /** The active account of the default login cannot be removed. */
  ActiveAccount: "active-account",
  /** A login ended on another real account than the one expected. */
  IdentityMismatch: "identity-mismatch",
  /** The state changed between the question and the action (for example another swap happened). */
  StateChanged: "state-changed",
  /** The arguments are wrong (a missing value, a combination that does not exist). */
  InvalidInput: "invalid-input",
  /** A value is outside what is allowed. */
  InvalidValue: "invalid-value",
  UnknownSetting: "unknown-setting",
  /** Something already exists and was not overwritten. */
  AlreadyExists: "already-exists",
  /** Unattended swapping is not authorized (`auto.json` missing or off). */
  NotAuthorized: "not-authorized",
  /** A state file is not valid; `cca` left it untouched. */
  ConfigInvalid: "config-invalid",
  /** This platform, or this machine's setup, cannot do it (for example no systemd user manager). */
  Unsupported: "unsupported",
  /** Installing or removing a scheduler job did not work. */
  ScheduleFailed: "schedule-failed",
  LoginFailed: "login-failed",
  LoginCancelled: "login-cancelled",
  LoginTimeout: "login-timeout",
  /** A swap was refused before it changed anything, for a reason without a code of its own. */
  SwapRefused: "swap-refused",
  /** A swap started and was rolled back, or could not be restored. */
  SwapFailed: "swap-failed",
  /** A refusal with a message for the user and no code of its own. */
  Failed: "failed",
  /** Something unexpected; the message never carries internal text. */
  Internal: "internal",
} as const;
export type ErrorCodeName = (typeof ErrorCode)[keyof typeof ErrorCode];

/** Exit code of a failure: 2 for a request that was wrong or not allowed, 1 for the rest. */
export function exitCodeOf(code: ErrorCodeName): number {
  switch (code) {
    case ErrorCode.NotConfirmed:
    case ErrorCode.LiveRequired:
    case ErrorCode.NotInteractive:
    case ErrorCode.NotAuthorized:
    case ErrorCode.InvalidInput:
    case ErrorCode.InvalidValue:
    case ErrorCode.UnknownSetting:
      return 2;
    default:
      return 1;
  }
}
