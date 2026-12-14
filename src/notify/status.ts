import type { ExecutableResolver, NotifyCommandRunner } from "./notifier.js";
import { OsChannel, type OsChannelDeps, type OsProbe } from "./os-channel.js";
import {
  type NotifyConfig,
  NotifyKind,
  type NotifySettings,
  resolveNotifySettings,
  usesCustomCommand,
} from "./settings.js";
import { WA_PROGRAM, WhatsAppFailure, WhatsAppNotifier, WhatsAppNotifyError } from "./whatsapp-notifier.js";

/** The channel the next message would take, or `fallback` (terminal and log only) when nothing else is ready. */
export const PlannedChannel = {
  Command: "command",
  WhatsApp: "whatsapp",
  Os: "os",
  Fallback: "fallback",
} as const;
export type PlannedChannel = (typeof PlannedChannel)[keyof typeof PlannedChannel];

export interface NotifyStatus {
  readonly settings: NotifySettings;
  /** Why WhatsApp is not used (`ready` when it would be); `skipped` when the settings leave it out. */
  readonly whatsapp: "ready" | "skipped" | WhatsAppFailure;
  /** What the desktop channel found on this machine; null = the desktop channel is switched off or skipped. */
  readonly os: OsProbe | null;
  readonly osSkippedBecause: string | null;
  readonly wouldUse: PlannedChannel;
}

export interface NotifyStatusDeps {
  readonly config: NotifyConfig | null | undefined;
  readonly runner: NotifyCommandRunner;
  readonly resolveExecutable?: ExecutableResolver;
  readonly os?: OsChannelDeps;
}

const OS_OFF_REASON = "the desktop channel is switched off for this process (CCA_NOTIFY_OS=off)";

async function whatsappState(deps: NotifyStatusDeps): Promise<"ready" | WhatsAppFailure> {
  const program = (await deps.resolveExecutable?.(WA_PROGRAM)) ?? null;
  try {
    await new WhatsAppNotifier(deps.runner, program).check();
    return "ready";
  } catch (error) {
    return error instanceof WhatsAppNotifyError ? error.reason : WhatsAppFailure.StatusFailed;
  }
}

/** Reads what each channel would do right now, without sending anything. Mirrors the chain of `createNotifier`. */
export async function readNotifyStatus(deps: NotifyStatusDeps): Promise<NotifyStatus> {
  const settings = resolveNotifySettings(deps.config);
  const useWhatsApp = settings.channel === "auto" || settings.channel === "whatsapp";
  const useOs = settings.channel === "auto" || settings.channel === "os";
  const whatsapp = useWhatsApp ? await whatsappState(deps) : "skipped";
  let os: OsProbe | null = null;
  let osSkippedBecause: string | null = null;
  if (!useOs) osSkippedBecause = `channel is "${settings.channel}"`;
  else if (deps.os === undefined) osSkippedBecause = OS_OFF_REASON;
  else os = await new OsChannel(deps.os).probe();

  let wouldUse: PlannedChannel = PlannedChannel.Fallback;
  if (usesCustomCommand(settings)) wouldUse = PlannedChannel.Command;
  else if (whatsapp === "ready") wouldUse = PlannedChannel.WhatsApp;
  else if (os?.notification.available === true) wouldUse = PlannedChannel.Os;
  return { settings, whatsapp, os, osSkippedBecause, wouldUse };
}

const WHATSAPP_TEXT: Readonly<Record<"ready" | "skipped" | WhatsAppFailure, string>> = {
  ready: "installed, connected and supports notifications from other tools",
  skipped: "not used (see channel)",
  [WhatsAppFailure.NotInstalled]: "not installed (optional)",
  [WhatsAppFailure.Unsupported]: "installed, but too old for notifications from other tools",
  [WhatsAppFailure.StatusFailed]: "installed, but its status could not be read",
  [WhatsAppFailure.NotConnected]: "installed, but not connected to WhatsApp",
  [WhatsAppFailure.SendFailed]: "installed, but did not send the last message",
};

/** The `Notification:` lines of `cca auto config`: the first keeps its wording from before the desktop channel. */
export function describeNotifyConfig(config: NotifyConfig | null | undefined): string[] {
  const settings = resolveNotifySettings(config);
  const first =
    settings.command === null
      ? "WhatsApp Agent Assistant when it is installed, fallback terminal/log"
      : `custom command ${settings.command.join(" ")}`;
  const off = Object.values(NotifyKind).filter((kind) => !settings.kinds[kind]);
  return [
    first,
    `Desktop and channels: channel ${settings.channel} (auto: WhatsApp when ready, then a desktop notification, then terminal/log; whatsapp, os or none narrow it); messages turned off: ${off.length === 0 ? "none" : off.join(", ")}; dialog timeout ${settings.dialogTimeoutSeconds} s; see cca notify status`,
  ];
}

/** Human text of `cca notify status`. Fixed sentences only: nothing from a program's output is copied. */
export function describeNotifyStatus(status: NotifyStatus): string[] {
  const { settings } = status;
  const lines = [
    `Channel preference: ${settings.channel}${settings.command === null ? "" : usesCustomCommand(settings) ? " (a custom notify.command replaces the others)" : " (notify.command is ignored while channel is not auto)"}`,
    `Message kinds: ${Object.values(NotifyKind)
      .map((kind) => `${kind} ${settings.kinds[kind] ? "on" : "off"}`)
      .join(", ")}`,
    `Dialog timeout: ${settings.dialogTimeoutSeconds} s`,
    `WhatsApp assistant: ${WHATSAPP_TEXT[status.whatsapp]}`,
  ];
  if (status.os === null) lines.push(`Desktop (${status.osSkippedBecause ?? "off"}): not used`);
  else {
    lines.push(
      `Desktop platform: ${status.os.platform}`,
      `Desktop notification: ${status.os.notification.available ? `available (${status.os.notification.program})` : `not available: ${status.os.notification.detail}`}`,
      `Desktop dialog (questions): ${status.os.dialog.available ? `available (${status.os.dialog.program})` : `not available: ${status.os.dialog.detail}`}`,
    );
  }
  lines.push(`The next message would go through: ${status.wouldUse}`);
  return lines;
}
