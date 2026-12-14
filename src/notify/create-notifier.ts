import { CommandNotifier } from "./command-notifier.js";
import { FallbackNotifier } from "./fallback-notifier.js";
import {
  type ExecutableResolver,
  type Notifier,
  NotifyChannel,
  type NotifyCommandRunner,
} from "./notifier.js";
import { OsChannel, type OsChannelDeps } from "./os-channel.js";
import { OsNotifier } from "./os-notifier.js";
import {
  type NotifyKind,
  type NotifySettings,
  resolveNotifySettings,
  usesCustomCommand,
} from "./settings.js";
import { WA_PROGRAM, WhatsAppNotifier } from "./whatsapp-notifier.js";

export interface NotifierFactoryDeps {
  readonly runner: NotifyCommandRunner;
  /** Same executable lookup used for `claude`. Absent = `wa` is treated as not installed. */
  readonly resolveExecutable?: ExecutableResolver;
  /** The resolved `notify` block of auto.json; absent = automatic mode with every kind on. */
  readonly settings?: NotifySettings;
  /** Custom `notify.command` (an advanced override), when `settings` is not given; null = automatic mode. */
  readonly customCommand?: readonly string[] | null;
  /**
   * The desktop channel of this machine. Absent = there is no desktop channel (tests, or a caller that did not ask for
   * it): the chain goes straight from WhatsApp to the terminal/log fallback.
   */
  readonly os?: OsChannelDeps;
  readonly writeTerminal: ((text: string) => void) | null;
  readonly log: (line: string) => void;
}

/**
 * Automatic mode: WhatsApp when `wa` resolves and is connected, then the desktop notification, then the fallback.
 * `channel` in `notify` narrows the chain (`whatsapp`, `os`, `none`).
 */
class AutoNotifier implements Notifier {
  constructor(
    private readonly deps: NotifierFactoryDeps,
    private readonly settings: NotifySettings,
    private readonly fallback: Notifier,
  ) {}

  async send(text: string): Promise<NotifyChannel> {
    const { channel } = this.settings;
    if (channel === "auto" || channel === "whatsapp") {
      // Resolved on every send: installing `wa` later starts working without a restart.
      const program = (await this.deps.resolveExecutable?.(WA_PROGRAM)) ?? null;
      if (program !== null) {
        try {
          return await new WhatsAppNotifier(this.deps.runner, program).send(text);
        } catch {
          // Falls through to the next channel.
        }
      }
    }
    if ((channel === "auto" || channel === "os") && this.deps.os !== undefined) {
      try {
        return await new OsNotifier(new OsChannel(this.deps.os)).send(text);
      } catch {
        // Falls through to the fallback.
      }
    }
    return this.fallback.send(text);
  }
}

/** Writes a kind that is turned off only to the log: it stays traceable, nobody is interrupted. */
class KindGate implements Notifier {
  constructor(
    private readonly inner: Notifier,
    private readonly settings: NotifySettings,
    private readonly log: (line: string) => void,
  ) {}

  async send(text: string, kind?: NotifyKind): Promise<NotifyChannel> {
    if (kind !== undefined && !this.settings.kinds[kind]) {
      this.log(`Notification (${kind} messages are turned off in auto.json): ${text.replaceAll("\n", " ")}`);
      // The log line is the record; the event says `fallback`, never `sent`.
      return NotifyChannel.Fallback;
    }
    return this.inner.send(text, kind);
  }
}

/**
 * Chooses the notification channel. A custom `notify.command` wins when `channel` is `auto` (its failure throws, so
 * the event says `failed`); otherwise WhatsApp, the desktop and the terminal/log fallback, in that order.
 */
export function createNotifier(deps: NotifierFactoryDeps): Notifier {
  const base = resolveNotifySettings(null);
  const settings: NotifySettings = deps.settings ?? { ...base, command: deps.customCommand ?? null };
  const fallback = new FallbackNotifier({ writeTerminal: deps.writeTerminal, log: deps.log });
  const inner: Notifier = usesCustomCommand(settings)
    ? new CommandNotifier(deps.runner, settings.command ?? [])
    : settings.channel === "none"
      ? fallback
      : new AutoNotifier(deps, settings, fallback);
  return new KindGate(inner, settings, deps.log);
}
