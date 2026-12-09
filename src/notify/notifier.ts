/** Where a notification ended up. Recorded in events so a delivery is never confused with a fallback. */
export const NotifyChannel = {
  /** Sent through the WhatsApp Agent Assistant (`wa`). */
  WhatsApp: "whatsapp",
  /** Sent through the custom `notify.command` of auto.json. */
  Command: "command",
  /** Not sent anywhere: shown in the terminal (when there is one) and written to the log of the run. */
  Fallback: "fallback",
} as const;
export type NotifyChannel = (typeof NotifyChannel)[keyof typeof NotifyChannel];

/**
 * Sends the notification and says which channel handled it. A failure throws; the caller decides that this
 * never undoes the swap.
 */
export interface Notifier {
  send(text: string): Promise<NotifyChannel>;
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
