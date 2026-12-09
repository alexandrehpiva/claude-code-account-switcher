/** Stable refusal codes (for programmatic callers that should not parse the message). */
export const SwapRefusalCode = {
  /** Credential without identity (or the reverse) in the slot: what Claude Code wrote does not match what cca expects. */
  IncoherentSlot: "incoherent-slot",
  /** The slot was written a few seconds ago (some Claude Code process refreshing the credential): worth retrying soon. */
  RecentSlotWrite: "recent-slot-write",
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
