/** How the account of a counted response was found. */
export const Attribution = {
  /** Measured: the session wrote the account's identity hash, or the file lives in that account's own folder. */
  Recorded: "recorded",
  /** Estimated: the swap journal says which account held the default login at that moment. */
  Timeline: "timeline",
  /** Neither: before the first journal entry, or the identity hash is not a registered account. */
  Unknown: "unknown",
} as const;
export type AttributionName = (typeof Attribution)[keyof typeof Attribution];
export const ATTRIBUTION_VALUES = [Attribution.Recorded, Attribution.Timeline, Attribution.Unknown] as const;

/** Version of the `cca usage tokens --json` document. */
export const USAGE_REPORT_VERSION = 1;
/** Version of the incremental cache file. */
export const USAGE_CACHE_VERSION = 1;

/** The cache keeps counters per 15-minute slot (UTC), so any time zone offset (even 30 or 45 minutes) maps to whole slots. */
export const SLOT_MS = 15 * 60_000;

/** Lines longer than this are skipped (still counted as read): a response record is a few kilobytes. */
export const MAX_LINE_BYTES = 32 * 1024 * 1024;
export const READ_CHUNK_BYTES = 1024 * 1024;

/** Record types the counter reads; everything else is skipped without being parsed. */
export const RecordType = { Assistant: "assistant", SessionOwner: "session-owner" } as const;

/** Model name the Claude Code writes for responses it made up itself (no API call, no tokens). */
export const SYNTHETIC_MODEL = "<synthetic>";
/** `usage.speed` value of fast mode. */
export const FAST_SPEED = "fast";

/** Folder names Claude Code uses inside a config folder, and where a subagent's records live. */
export const PROJECTS_DIR = "projects";
export const SUBAGENTS_DIR = "subagents";
export const RECORD_EXTENSION = ".jsonl";

export const DEFAULT_WINDOW_DAYS = 30;
