import type { AutoConfigStore } from "../auto/auto-config.js";
import { raiseAlarm } from "../notify/alarm.js";
import type { ExecutableResolver, NotifyCommandRunner } from "../notify/notifier.js";
import type { Alerter } from "./interceptor.js";

export interface WhatsAppAlerterDeps {
  readonly config: AutoConfigStore;
  readonly runner: NotifyCommandRunner;
  readonly resolveExecutable: ExecutableResolver;
}

/**
 * One WhatsApp message per situation (the key), through `wa notify --kind question --session <alarm session>`, the
 * same channel auto-swap uses. A repeated key is dropped, so twenty agents hitting the same wall give one message.
 */
export class WhatsAppAlerter implements Alerter {
  private readonly sent = new Set<string>();

  constructor(private readonly deps: WhatsAppAlerterDeps) {}

  async once(key: string, text: string): Promise<void> {
    if (this.sent.has(key)) return;
    this.sent.add(key);
    let sessionId: string | null = null;
    try {
      sessionId = (await this.deps.config.load())?.alarmSessionId ?? null;
    } catch {
      sessionId = null;
    }
    await raiseAlarm({
      runner: this.deps.runner,
      resolveExecutable: this.deps.resolveExecutable,
      sessionId,
      text,
    });
  }
}
