/** Stable refusal codes (for programmatic callers that should not parse the message). */
export const SwapRefusalCode = {
  /** Credential without identity (or the reverse) in the slot: what Claude Code wrote does not match what cca expects. */
  IncoherentSlot: "incoherent-slot",
  /** The slot was written a few seconds ago (some Claude Code process refreshing the credential): worth retrying soon. */
  RecentSlotWrite: "recent-slot-write",
  /** Another swap holds the exclusive lock (and the optional queue wait ran out): worth retrying soon. */
  LockBusy: "lock-busy",
  /** The account has no login in the vault. */
  NoLogin: "no-login",
  /** The id is already in the vault and the login did not ask to replace it. */
  AccountExists: "account-exists",
  /** The login is the same real account as another id in the vault. */
  SameRealAccount: "same-real-account",
  /** The login belongs to another real account than the id being replaced. */
  IdentityMismatch: "identity-mismatch",
  /** The account is the one live in the default login. */
  ActiveAccount: "active-account",
} as const;
export type SwapRefusalCodeName = (typeof SwapRefusalCode)[keyof typeof SwapRefusalCode];

/** Swap refused before touching anything. The message is for the user, in plain English, and carries no secret. */
export class SwapRefusedError extends Error {
  constructor(
    message: string,
    readonly code: SwapRefusalCodeName | null = null,
  ) {
    super(message);
    this.name = "SwapRefusedError";
  }
}

/**
 * Verification found that something else overwrote the slot while the swap was writing it (a Claude Code process
 * refreshing a token it had read before the swap). The swap rolls back; retrying it is the right answer.
 */
export class SlotOverwrittenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SlotOverwrittenError";
  }
}
