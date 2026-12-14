import type { AutoConfigStore } from "../auto/auto-config.js";
import { raiseAlarm } from "../notify/alarm.js";
import { alarmRouteOf } from "../notify/alarm-route.js";
import type { ExecutableResolver, NotifyCommandRunner } from "../notify/notifier.js";
import type { OsChannelDeps } from "../notify/os-channel.js";
import type { NotifyConfig } from "../notify/settings.js";
import type { Alerter } from "./interceptor.js";

export interface WhatsAppAlerterDeps {
  readonly config: AutoConfigStore;
  readonly runner: NotifyCommandRunner;
  readonly resolveExecutable: ExecutableResolver;
  /** The desktop notification channel; absent = none. */
  readonly os?: OsChannelDeps;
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
    let notify: NotifyConfig | null = null;
    try {
      const config = await this.deps.config.load();
      sessionId = config?.alarmSessionId ?? null;
      notify = config?.notify ?? null;
    } catch {
      sessionId = null;
    }
    await raiseAlarm({
      runner: this.deps.runner,
      resolveExecutable: this.deps.resolveExecutable,
      sessionId,
      route: alarmRouteOf(notify, this.deps.os),
      text,
    });
  }
}
