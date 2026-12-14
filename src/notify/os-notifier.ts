import { type Notifier, NotifyChannel } from "./notifier.js";
import type { OsChannel } from "./os-channel.js";

/** The desktop notification as a `Notifier`: a failure throws `OsNotifyError`, which the chain turns into the fallback. */
export class OsNotifier implements Notifier {
  constructor(private readonly channel: OsChannel) {}

  async send(text: string): Promise<NotifyChannel> {
    await this.channel.notify(text);
    return NotifyChannel.Os;
  }
}
