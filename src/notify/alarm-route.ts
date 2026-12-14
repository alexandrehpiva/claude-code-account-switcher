import type { AlarmRoute } from "./alarm.js";
import { OsChannel, type OsChannelDeps } from "./os-channel.js";
import { type NotifyConfig, NotifyKind, resolveNotifySettings } from "./settings.js";

/**
 * Where an alarm may go under the `notify` block: turned off, WhatsApp only, desktop only or both (WhatsApp first).
 * `os` absent = there is no desktop channel to use. An alarm does not use `notify.command`, as before.
 */
export function alarmRouteOf(
  config: NotifyConfig | null | undefined,
  os: OsChannelDeps | undefined,
): AlarmRoute {
  const settings = resolveNotifySettings(config);
  const muted = !settings.kinds[NotifyKind.Alarm] || settings.channel === "none";
  const channel = os === undefined ? null : new OsChannel(os);
  return {
    enabled: !muted,
    whatsapp: settings.channel === "auto" || settings.channel === "whatsapp",
    os:
      channel !== null && (settings.channel === "auto" || settings.channel === "os")
        ? (text) => channel.notify(text)
        : null,
  };
}
