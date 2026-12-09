import { type Notifier, NotifyChannel, type NotifyCommandRunner } from "./notifier.js";

/** Name of the WhatsApp Agent Assistant command, looked up on the PATH. */
export const WA_PROGRAM = "wa";
/** Connection check: prints a JSON object whose `state` is "connected" when ready. */
export const WA_STATUS_ARGS: readonly string[] = ["status", "--json"];
/** Send: the message goes on stdin (`--text -`), never in the arguments. */
export const WA_NOTIFY_ARGS: readonly string[] = ["notify", "--kind", "final_report", "--text", "-"];
const CONNECTED_STATE = "connected";

export const WhatsAppFailure = {
  NotInstalled: "not-installed",
  /** `wa status --json` failed, timed out or did not print a JSON object. */
  StatusFailed: "status-failed",
  NotConnected: "not-connected",
  SendFailed: "send-failed",
} as const;
export type WhatsAppFailure = (typeof WhatsAppFailure)[keyof typeof WhatsAppFailure];

const FAILURE_MESSAGES: Readonly<Record<WhatsAppFailure, string>> = {
  [WhatsAppFailure.NotInstalled]: "the WhatsApp Agent Assistant (wa) is not installed",
  [WhatsAppFailure.StatusFailed]: "could not read the WhatsApp Agent Assistant status",
  [WhatsAppFailure.NotConnected]: "the WhatsApp Agent Assistant is not connected to WhatsApp",
  [WhatsAppFailure.SendFailed]: "the WhatsApp Agent Assistant did not send the message",
};

/** Fixed, safe message per failure: the error output of `wa` is discarded because it may carry arguments. */
export class WhatsAppNotifyError extends Error {
  constructor(readonly reason: WhatsAppFailure) {
    super(FAILURE_MESSAGES[reason]);
    this.name = "WhatsAppNotifyError";
  }
}

/**
 * Adapter for the WhatsApp Agent Assistant. Checks `wa status --json` on every send (nothing is cached, so
 * connecting the assistant later starts working by itself), then `wa notify`. The assistant decides the
 * recipient; no number is ever passed.
 */
export class WhatsAppNotifier implements Notifier {
  /** `program` is the resolved `wa` executable; null = not installed. */
  constructor(
    private readonly runner: NotifyCommandRunner,
    private readonly program: string | null,
  ) {}

  async send(text: string): Promise<NotifyChannel> {
    if (this.program === null) throw new WhatsAppNotifyError(WhatsAppFailure.NotInstalled);
    await this.assertConnected(this.program);
    try {
      await this.runner.run(this.program, WA_NOTIFY_ARGS, text);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.SendFailed);
    }
    return NotifyChannel.WhatsApp;
  }

  private async assertConnected(program: string): Promise<void> {
    let output: string;
    try {
      output = await this.runner.run(program, WA_STATUS_ARGS);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.StatusFailed);
    }
    let status: unknown;
    try {
      status = JSON.parse(output);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.StatusFailed);
    }
    if (typeof status !== "object" || status === null || Array.isArray(status)) {
      throw new WhatsAppNotifyError(WhatsAppFailure.StatusFailed);
    }
    if ((status as { state?: unknown }).state !== CONNECTED_STATE) {
      throw new WhatsAppNotifyError(WhatsAppFailure.NotConnected);
    }
  }
}
