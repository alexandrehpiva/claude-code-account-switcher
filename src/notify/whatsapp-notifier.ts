import { type Notifier, NotifyChannel, type NotifyCommandRunner } from "./notifier.js";

/** Name of the WhatsApp Agent Assistant command, looked up on the PATH. */
export const WA_PROGRAM = "wa";
/** Installation check: exits 0 when the command works. */
export const WA_VERSION_ARGS: readonly string[] = ["--version"];
/** Feature check: the help of `notify` lists `--source` only in versions that support local tools. */
export const WA_NOTIFY_HELP_ARGS: readonly string[] = ["notify", "--help"];
const SOURCE_FLAG = "--source";
/** Label that identifies this tool in the assistant's message header and rate limit. */
export const WA_SOURCE = "cca";
/** Connection check: prints a JSON object whose `state` is "connected" when ready. */
export const WA_STATUS_ARGS: readonly string[] = ["status", "--json"];
/** Send: the message goes on stdin (`--text -`), never in the arguments. */
export const WA_NOTIFY_ARGS: readonly string[] = [
  "notify",
  "--kind",
  "final_report",
  "--source",
  WA_SOURCE,
  "--text",
  "-",
];
const CONNECTED_STATE = "connected";

export const WhatsAppFailure = {
  /** `wa` is not on the PATH, or `wa --version` did not exit 0. */
  NotInstalled: "not-installed",
  /** The installed version does not list `--source` in `wa notify --help`. */
  Unsupported: "unsupported",
  /** `wa status --json` failed, timed out or did not print a JSON object. */
  StatusFailed: "status-failed",
  NotConnected: "not-connected",
  SendFailed: "send-failed",
} as const;
export type WhatsAppFailure = (typeof WhatsAppFailure)[keyof typeof WhatsAppFailure];

const FAILURE_MESSAGES: Readonly<Record<WhatsAppFailure, string>> = {
  [WhatsAppFailure.NotInstalled]: "the WhatsApp Agent Assistant (wa) is not installed",
  [WhatsAppFailure.Unsupported]:
    "the installed WhatsApp Agent Assistant does not support notifications from other tools",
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
 * Adapter for the WhatsApp Agent Assistant. Checks `wa --version`, `wa status --json` and the `--source`
 * option of `wa notify --help` on every send (nothing is cached, so installing, connecting or upgrading the
 * assistant later starts working by itself), then runs `wa notify`. Only exit codes decide success; the error
 * output of `wa` is never read. The assistant decides the
 * recipient; no number is ever passed.
 */
export class WhatsAppNotifier implements Notifier {
  /** `program` is the resolved `wa` executable; null = not installed. */
  constructor(
    private readonly runner: NotifyCommandRunner,
    private readonly program: string | null,
  ) {}

  /** The checks that come before a send, without sending anything (`cca notify status`). Throws `WhatsAppNotifyError`. */
  async check(): Promise<void> {
    if (this.program === null) throw new WhatsAppNotifyError(WhatsAppFailure.NotInstalled);
    await this.assertInstalled(this.program);
    await this.assertConnected(this.program);
    await this.assertSupportsSource(this.program);
  }

  async send(text: string): Promise<NotifyChannel> {
    await this.check();
    if (this.program === null) throw new WhatsAppNotifyError(WhatsAppFailure.NotInstalled);
    try {
      await this.runner.run(this.program, WA_NOTIFY_ARGS, text);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.SendFailed);
    }
    return NotifyChannel.WhatsApp;
  }

  private async assertInstalled(program: string): Promise<void> {
    try {
      await this.runner.run(program, WA_VERSION_ARGS);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.NotInstalled);
    }
  }

  private async assertSupportsSource(program: string): Promise<void> {
    let help: string;
    try {
      help = await this.runner.run(program, WA_NOTIFY_HELP_ARGS);
    } catch {
      throw new WhatsAppNotifyError(WhatsAppFailure.Unsupported);
    }
    if (!help.includes(SOURCE_FLAG)) throw new WhatsAppNotifyError(WhatsAppFailure.Unsupported);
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
