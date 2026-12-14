import type { NotifyKind } from "./settings.js";

/** Where a notification ended up. Recorded in events so a delivery is never confused with a fallback. */
export const NotifyChannel = {
  /** Sent through the WhatsApp Agent Assistant (`wa`). */
  WhatsApp: "whatsapp",
  /** Sent through the custom `notify.command` of auto.json. */
  Command: "command",
  /** Shown by the operating system (macOS notification, Windows toast through WSL, `notify-send`). */
  Os: "os",
  /** Not sent anywhere: shown in the terminal (when there is one) and written to the log of the run. */
  Fallback: "fallback",
} as const;
export type NotifyChannel = (typeof NotifyChannel)[keyof typeof NotifyChannel];

/**
 * Sends the notification and says which channel handled it. A failure throws; the caller decides that this
 * never undoes the swap.
 */
export interface Notifier {
  /** `kind` says what the message is about, so a kind turned off in `notify.kinds` is not sent; absent = always sent. */
  send(text: string, kind?: NotifyKind): Promise<NotifyChannel>;
}

/**
 * Port to run a program by argv (no shell) with optional text on stdin. The notify layer declares its own
 * so it depends on nothing else; the command runner of the `auto` layer satisfies it structurally.
 */
export interface NotifyCommandRunner {
  run(command: string, args: readonly string[], input?: string): Promise<string>;
}

/** Finds a program by name on the PATH; null = not found. */
export type ExecutableResolver = (name: string) => Promise<string | null>;
