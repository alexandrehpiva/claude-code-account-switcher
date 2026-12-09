import { type Notifier, NotifyChannel } from "./notifier.js";

export interface FallbackDeps {
  /** Writes to the user's terminal; null = there is no terminal (a scheduled run). */
  readonly writeTerminal: ((text: string) => void) | null;
  /** Writes to the log of the run (`auto.log` or `guard.log` under launchd). */
  readonly log: (line: string) => void;
}

/**
 * Last resort when the message cannot go through WhatsApp: shows it where the user can still find it.
 * It never throws, so a swap or a guard pause is never affected by it.
 */
export class FallbackNotifier implements Notifier {
  constructor(private readonly deps: FallbackDeps) {}

  async send(text: string): Promise<NotifyChannel> {
    try {
      this.deps.writeTerminal?.(text);
    } catch {
      // A closed terminal must not stop the log line below.
    }
    this.deps.log(`Notification (not sent through WhatsApp): ${text.replaceAll("\n", " ")}`);
    return NotifyChannel.Fallback;
  }
}

/** Writes to stderr only when it is a terminal; null otherwise (launchd, pipes). */
export function stderrTerminalWriter(): ((text: string) => void) | null {
  if (process.stderr.isTTY !== true) return null;
  return (text) => {
    process.stderr.write(`\n${text}\n\n`);
  };
}
