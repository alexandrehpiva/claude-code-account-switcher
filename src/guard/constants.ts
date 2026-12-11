/** Literal program mark searched for in the bytes of the Claude Code binary, with the reason the swap depends on it. */
export interface StaticMark {
  /** Stable identifier for events and reports. */
  readonly id: string;
  /** Exact text searched for in the bytes. Never interpreted natural language: it is the literal the program carries. */
  readonly literal: string;
  /** Why the swap depends on this (goes into the notification and the self-heal prompt). */
  readonly reason: string;
}

/**
 * Marks verified against the bytes of the `claude` binary (checked on versions 2.1.332 and 2.1.339).
 *
 * Not included: `Claude Code-credentials` and the `"-credentials"` suffix. Claude Code builds the item name at
 * runtime (`Claude Code` + suffix + folder hash) and, from 2.1.339 on, the suffix no longer exists as a literal
 * (the text is merged into the tail of other strings). The name is now checked by the `lab-keychain-name` lab,
 * which runs the binary and sees the name it actually queries (shown to be the same on 2.1.332 and 2.1.339).
 */
export const STATIC_MARKS: readonly StaticMark[] = [
  {
    id: "find-generic-password",
    literal: "find-generic-password",
    reason: "Claude Code reads the credential with the security find-generic-password command",
  },
  {
    id: "add-generic-password",
    literal: 'add-generic-password -U -a "',
    reason:
      "Claude Code writes the credential through security -i with this command; cca writes in the same format",
  },
  {
    id: "argv-overflow-message",
    literal: "exceed the security -i stdin limit; using argv",
    reason: "overflow path: a large credential goes through argv instead of stdin",
  },
  {
    id: "storage-write-lock",
    literal: ".storage-write",
    reason: "write lock of the secure storage; the swap must not step on it",
  },
  {
    id: "oauth-refresh-lock",
    literal: ".oauth_refresh.lock",
    reason: "token refresh lock; the swap refuses to write during a refresh",
  },
  {
    id: "oauth-account-key",
    literal: "oauthAccount",
    reason: "key of .claude.json holding the account identity; the swap rewrites only this key",
  },
  {
    id: "config-dir-env",
    literal: "CLAUDE_CONFIG_DIR",
    reason: "variable that separates each account's folder (launcher and labs)",
  },
  {
    id: "keychain-overflow",
    literal: "keychainOverflow",
    reason: "mark of the Keychain overflow format (-overflow-a/b parts) that cca refuses to touch",
  },
];

/** Outcome of checking a version. */
export const CheckFailure = {
  /** A static mark disappeared from the binary. */
  MarkMissing: "mark-missing",
  /** The lab run with the new binary did not come out coherent. */
  LabFailed: "lab-failed",
  /** The binary could not be read. */
  Unreadable: "unreadable",
} as const;
export type CheckFailure = (typeof CheckFailure)[keyof typeof CheckFailure];

/** Reason for a pause (the check failures, plus what the auto-swap cycle sees). */
export const PauseReason = {
  ...CheckFailure,
  /** The slot has a credential without an identity (or the reverse): what Claude Code writes does not match what is expected. */
  IncoherentSlot: "incoherent-slot",
} as const;
export type PauseReason = (typeof PauseReason)[keyof typeof PauseReason];

export const BinarySource = { Path: "path", Extension: "extension" } as const;
export type BinarySource = (typeof BinarySource)[keyof typeof BinarySource];

export const GuardEventType = {
  Check: "guard.check",
  Pause: "guard.pause",
  Resume: "guard.resume",
  Heal: "guard.heal",
  Notify: "guard.notify",
  /** The watchdog found the auto job stopped, hung or not measuring (or back to normal). */
  Watchdog: "guard.watchdog",
} as const;
export type GuardEventType = (typeof GuardEventType)[keyof typeof GuardEventType];

export const GUARD_LAUNCH_AGENT_LABEL = "com.claude-accounts.guard";
/** The guard also carries the watchdog of the auto job, so it wakes every 5 min (a verified version returns quickly). */
export const GUARD_INTERVAL_SECONDS = 300;
export const EXTENSION_FOLDER_PREFIX = "anthropic.claude-code-";
export const EXTENSION_BINARY_PARTS: readonly string[] = ["resources", "native-binary", "claude"];
export const HEAL_BRANCH_PREFIX = "guard/fix-";
export const MAX_DIAGNOSTIC_CHARS = 1500;
/** Minimum wait between two lookups for an account with headroom for self-heal (the lookup measures live usage). */
export const HEAL_RETRY_INTERVAL_MS = 60 * 60_000;

/** Tools of the self-heal session: the minimum to read, edit and run git/pnpm/node. No WebFetch, no Agent. */
export const HEAL_ALLOWED_TOOLS: readonly string[] = [
  "Read",
  "Edit",
  "Write",
  "Glob",
  "Grep",
  "Bash(git:*)",
  "Bash(pnpm:*)",
  "Bash(node:*)",
  "Bash(strings:*)",
  "Bash(ls:*)",
];

/** Explicitly denied in the self-heal session (it never pushes or publishes). */
export const HEAL_DENIED_TOOLS: readonly string[] = ["Bash(git push:*)", "Bash(pnpm publish:*)"];
