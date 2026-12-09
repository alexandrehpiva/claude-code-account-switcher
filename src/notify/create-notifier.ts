import { CommandNotifier } from "./command-notifier.js";
import { FallbackNotifier } from "./fallback-notifier.js";
import type { ExecutableResolver, Notifier, NotifyChannel, NotifyCommandRunner } from "./notifier.js";
import { WA_PROGRAM, WhatsAppNotifier } from "./whatsapp-notifier.js";

export interface NotifierFactoryDeps {
  readonly runner: NotifyCommandRunner;
  /** Same executable lookup used for `claude`. Absent = `wa` is treated as not installed. */
  readonly resolveExecutable?: ExecutableResolver;
  /** Custom `notify.command` of auto.json (an advanced override); null = automatic mode. */
  readonly customCommand: readonly string[] | null;
  readonly writeTerminal: ((text: string) => void) | null;
  readonly log: (line: string) => void;
}

/** Automatic mode: WhatsApp when `wa` resolves and is connected; the fallback otherwise or when the send fails. */
class AutoNotifier implements Notifier {
  constructor(
    private readonly deps: NotifierFactoryDeps,
    private readonly fallback: Notifier,
  ) {}

  async send(text: string): Promise<NotifyChannel> {
    // Resolved on every send: installing `wa` later starts working without a restart.
    const program = (await this.deps.resolveExecutable?.(WA_PROGRAM)) ?? null;
    if (program === null) return this.fallback.send(text);
    try {
      return await new WhatsAppNotifier(this.deps.runner, program).send(text);
    } catch {
      return this.fallback.send(text);
    }
  }
}

/**
 * Chooses the notification channel. A custom `notify.command` wins (its failure throws, so the event says
 * `failed`); otherwise WhatsApp with the terminal/log fallback.
 */
export function createNotifier(deps: NotifierFactoryDeps): Notifier {
  if (deps.customCommand !== null) return new CommandNotifier(deps.runner, deps.customCommand);
  return new AutoNotifier(deps, new FallbackNotifier({ writeTerminal: deps.writeTerminal, log: deps.log }));
}
