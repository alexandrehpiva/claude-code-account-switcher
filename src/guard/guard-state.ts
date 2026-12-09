import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { BinarySource, CheckFailure, PauseReason } from "./constants.js";

const isoSchema = z.iso.datetime({ offset: true });

const verifiedSchema = z.strictObject({
  at: isoSchema,
  ok: z.boolean(),
  source: z.enum([BinarySource.Path, BinarySource.Extension]),
  /** Filled in when `ok` is false. */
  failure: z.enum([CheckFailure.MarkMissing, CheckFailure.LabFailed, CheckFailure.Unreadable]).nullable(),
  /** Short text without secrets: missing marks or the tail of the lab output. */
  diagnostic: z.string().nullable(),
});
export type VerifiedVersion = z.infer<typeof verifiedSchema>;

const pauseSchema = z.strictObject({
  at: isoSchema,
  /** Claude Code version tied to the pause; null when no version has been checked yet. */
  version: z.string().nullable(),
  reason: z.enum([
    PauseReason.MarkMissing,
    PauseReason.LabFailed,
    PauseReason.Unreadable,
    PauseReason.IncoherentSlot,
  ]),
  detail: z.string(),
});
export type GuardPause = z.infer<typeof pauseSchema>;

const lastCheckSchema = z.strictObject({
  at: isoSchema,
  /** true = all installed versions passed. */
  ok: z.boolean(),
  versions: z.array(z.string()),
});
export type LastCheck = z.infer<typeof lastCheckSchema>;

const healDeferredSchema = z.strictObject({
  at: isoSchema,
  /** Why self-heal could not start (so the version's attempt was NOT spent). */
  reason: z.literal("no-account"),
});
export type HealDeferred = z.infer<typeof healDeferredSchema>;

const routerCheckSchema = z.strictObject({
  at: isoSchema,
  ok: z.boolean(),
  /** Short text without secrets. Informational: it never pauses the swap of Claude accounts. */
  detail: z.string(),
});
export type RouterCheckState = z.infer<typeof routerCheckSchema>;

export const guardStateSchema = z.strictObject({
  version: z.literal(1),
  verified: z.record(z.string(), verifiedSchema),
  paused: pauseSchema.nullable(),
  lastCheck: lastCheckSchema.nullable(),
  /** `<version>|<reason>` keys already notified. */
  notified: z.array(z.string()),
  /** Versions whose self-heal has already been launched (once per version). */
  healed: z.array(z.string()),
  /** Versions whose self-heal waited for lack of a Claude account with headroom; the attempt is only spent on launch. */
  healDeferred: z.record(z.string(), healDeferredSchema).optional(),
  /** Last check of the local router (only exists while the router is installed). */
  router: routerCheckSchema.nullable().optional(),
});
export type GuardState = z.infer<typeof guardStateSchema>;

export function emptyGuardState(): GuardState {
  return { version: 1, verified: {}, paused: null, lastCheck: null, notified: [], healed: [] };
}

export function notifyKey(version: string | null, reason: string): string {
  return `${version ?? "-"}|${reason}`;
}

/**
 * `guard.json` (0600, atomic write). An unreadable file is treated as empty: it costs a new check and,
 * at worst, a repeated notification; it never takes down auto-swap or the guard.
 */
export class GuardStateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<GuardState> {
    try {
      const parsed = guardStateSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : emptyGuardState();
    } catch {
      return emptyGuardState();
    }
  }

  async save(state: GuardState): Promise<void> {
    await writeJsonAtomic(this.file, guardStateSchema.parse(state));
  }
}
