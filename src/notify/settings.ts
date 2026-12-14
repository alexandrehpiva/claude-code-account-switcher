import { z } from "zod";

/** Which channel the notifications prefer. `auto` = the chain: WhatsApp when ready, then the OS, then terminal/log. */
export const NOTIFY_CHANNEL_PREFERENCES = ["auto", "whatsapp", "os", "none"] as const;
export type NotifyChannelPreference = (typeof NOTIFY_CHANNEL_PREFERENCES)[number];
export const DEFAULT_NOTIFY_CHANNEL: NotifyChannelPreference = "auto";

/** The kinds of message the switcher sends; each one can be turned off on its own. */
export const NotifyKind = {
  /** A swap that happened (also the report of the sessions it woke). */
  Swap: "swap",
  /** A swap that did not happen: refused, failed, past its deadline, nobody to move to, or an identity problem. */
  Refusal: "refusal",
  /** The guard paused auto-swap (or resumed it). */
  GuardPause: "guardPause",
  /** An alarm: the measurement keeps failing, the threshold is passed without a swap, the monitor stopped. */
  Alarm: "alarm",
} as const;
export type NotifyKind = (typeof NotifyKind)[keyof typeof NotifyKind];

/** A dialog that nobody answers closes by itself after this long (s). */
export const DEFAULT_DIALOG_TIMEOUT_SECONDS = 60;
export const MIN_DIALOG_TIMEOUT_SECONDS = 5;
export const MAX_DIALOG_TIMEOUT_SECONDS = 600;

/**
 * The `notify` block of auto.json. Every field is optional so an old file (`{"command": [...]}`) and an empty block
 * stay valid; the defaults are applied by `resolveNotifySettings`, not by the schema.
 */
export const notifySchema = z.strictObject({
  /** Advanced override: a custom program (argv, no shell; the text goes through stdin). */
  command: z.array(z.string().min(1)).min(1).optional(),
  channel: z.enum(NOTIFY_CHANNEL_PREFERENCES).optional(),
  /** `false` silences one kind everywhere (it is still written to the log of the run). Absent = on. */
  kinds: z
    .strictObject({
      swap: z.boolean().optional(),
      refusal: z.boolean().optional(),
      guardPause: z.boolean().optional(),
      alarm: z.boolean().optional(),
    })
    .optional(),
  /** How long (s) an OS dialog waits for an answer before it closes and counts as "no answer". */
  dialogTimeoutSeconds: z
    .number()
    .int()
    .min(MIN_DIALOG_TIMEOUT_SECONDS)
    .max(MAX_DIALOG_TIMEOUT_SECONDS)
    .optional(),
});
export type NotifyConfig = z.infer<typeof notifySchema>;

export interface NotifySettings {
  readonly command: readonly string[] | null;
  readonly channel: NotifyChannelPreference;
  readonly kinds: Readonly<Record<NotifyKind, boolean>>;
  readonly dialogTimeoutSeconds: number;
}

/** Applies the defaults. `null` (no block) = everything automatic, every kind on. */
export function resolveNotifySettings(config: NotifyConfig | null | undefined): NotifySettings {
  return {
    command: config?.command ?? null,
    channel: config?.channel ?? DEFAULT_NOTIFY_CHANNEL,
    kinds: {
      [NotifyKind.Swap]: config?.kinds?.swap ?? true,
      [NotifyKind.Refusal]: config?.kinds?.refusal ?? true,
      [NotifyKind.GuardPause]: config?.kinds?.guardPause ?? true,
      [NotifyKind.Alarm]: config?.kinds?.alarm ?? true,
    },
    dialogTimeoutSeconds: config?.dialogTimeoutSeconds ?? DEFAULT_DIALOG_TIMEOUT_SECONDS,
  };
}

/**
 * Whether the custom command is the channel. An explicit `channel` other than `auto` wins over a command left in
 * the file; with `auto` (or absent) the command keeps its old meaning: it replaces everything else.
 */
export function usesCustomCommand(settings: NotifySettings): boolean {
  return settings.command !== null && settings.channel === "auto";
}
