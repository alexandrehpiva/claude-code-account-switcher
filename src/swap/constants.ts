/** Steps of a swap, in execution order (the trailing number is the step number). */
export const SwapStep = {
  Lock: "lock", // 1
  Backup: "backup", // 2
  ReturnOutgoing: "return-outgoing", // 3
  WriteCredential: "write-credential", // 4
  WriteIdentity: "write-identity", // 5
  Verify: "verify", // 6
  Commit: "commit", // 7
} as const;
export type SwapStepName = (typeof SwapStep)[keyof typeof SwapStep];

export const SWAP_STEP_ORDER: readonly SwapStepName[] = [
  SwapStep.Lock,
  SwapStep.Backup,
  SwapStep.ReturnOutgoing,
  SwapStep.WriteCredential,
  SwapStep.WriteIdentity,
  SwapStep.Verify,
  SwapStep.Commit,
];

export function stepNumber(step: SwapStepName): number {
  return SWAP_STEP_ORDER.indexOf(step) + 1;
}

export const StepStatus = { Started: "started", Done: "done", Failed: "failed" } as const;
export type StepStatusName = (typeof StepStatus)[keyof typeof StepStatus];

export const JournalKind = { Swap: "swap", Undo: "undo", Restore: "restore" } as const;
export type JournalKindName = (typeof JournalKind)[keyof typeof JournalKind];

export const SwapOutcome = {
  Running: "running",
  Committed: "committed",
  RolledBack: "rolled_back",
  RestoreFailed: "restore_failed",
  Refused: "refused",
  Noop: "noop",
  Restored: "restored",
} as const;
export type SwapOutcomeName = (typeof SwapOutcome)[keyof typeof SwapOutcome];

export const VaultState = { Parked: "parked", Active: "active" } as const;
export type VaultStateName = (typeof VaultState)[keyof typeof VaultState];

/** `Login` = independent login done by `cca vault login` (its own refresh token, not shared with any other account). */
export const SourceKind = { Slot: "slot", Folder: "folder", Login: "login" } as const;
export type SourceKindName = (typeof SourceKind)[keyof typeof SourceKind];

/** Claude Code's default slot item (no CLAUDE_CONFIG_DIR). */
export const SLOT_SERVICE = "Claude Code-credentials";
export const VAULT_SERVICE_PREFIX = "claude-accounts.";
export const BACKUP_SERVICE_PREFIX = "claude-accounts.backup.";

export const DEFAULT_RECENT_WRITE_WINDOW_MS = 10_000;
/**
 * Recent-write window of an urgent swap (an account at its limit): much shorter than the strict one, because the
 * exclusive lock, the atomic write and the post-write verification already cover the race that the window guards against.
 */
export const DEFAULT_URGENT_RECENT_WRITE_WINDOW_MS = 2_000;
/** How often a queued swap-lock acquisition looks at the lock again. */
export const DEFAULT_LOCK_POLL_MS = 100;
export const DEFAULT_LOCK_STALE_MS = 120_000;
export const DEFAULT_BACKUP_RETENTION = 5;
