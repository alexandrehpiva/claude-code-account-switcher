import type { ExecutableResolver, NotifyCommandRunner } from "./notifier.js";
import { WA_PROGRAM, WA_SOURCE } from "./whatsapp-notifier.js";

/** Notification kind the assistant uses for a question to the owner (the answer comes back to the session). */
const QUESTION_KIND = "question";
const FINAL_REPORT_KIND = "final_report";

export const AlarmChannel = {
  /** `wa notify --kind question --session <id>`: the owner is asked and the session is woken. */
  Session: "session",
  /** `wa notify --kind final_report --source cca`: a report to the owner only. */
  Report: "report",
  /** A desktop notification (macOS, Windows through WSL, `notify-send`): nobody is woken, the owner is told. */
  Os: "os",
  /** Alarms are turned off (`notify.kinds.alarm` or `notify.channel: "none"`): counted as handled, nothing sent. */
  Muted: "muted",
} as const;
export type AlarmChannel = (typeof AlarmChannel)[keyof typeof AlarmChannel];

/** Where an alarm may go, from the `notify` block of auto.json (see `alarmRouteOf`). Absent = WhatsApp only, as before. */
export interface AlarmRoute {
  /** false = alarms are turned off. */
  readonly enabled: boolean;
  /** false = the WhatsApp assistant is not used for alarms (`channel` is `os`). */
  readonly whatsapp: boolean;
  /** Shows the alarm on the desktop; throws when it could not. Null = no desktop channel. */
  readonly os: ((text: string) => Promise<void>) | null;
}

export interface AlarmOptions {
  readonly runner: NotifyCommandRunner;
  readonly resolveExecutable?: ExecutableResolver;
  /** Session of an agent to wake; null = only a report to the owner. */
  readonly sessionId: string | null;
  readonly text: string;
  readonly route?: AlarmRoute;
}

/**
 * Raises an alarm through the WhatsApp Agent Assistant: the text goes on stdin, the session id is the only argument
 * that varies. With a session, the notification wakes it (the assistant's inbox) so an agent can act through the
 * cca MCP server; if that is refused, a plain report is tried. Returns the channel that took it, or null.
 */
export async function raiseAlarm(options: AlarmOptions): Promise<AlarmChannel | null> {
  const route = options.route;
  if (route !== undefined && !route.enabled) return AlarmChannel.Muted;
  const viaWhatsApp = route === undefined || route.whatsapp ? await raiseViaWhatsApp(options) : null;
  if (viaWhatsApp !== null) return viaWhatsApp;
  if (route?.os === null || route?.os === undefined) return null;
  try {
    await route.os(options.text);
    return AlarmChannel.Os;
  } catch {
    return null;
  }
}

async function raiseViaWhatsApp(options: AlarmOptions): Promise<AlarmChannel | null> {
  const program = (await options.resolveExecutable?.(WA_PROGRAM)) ?? null;
  if (program === null) return null;
  if (options.sessionId !== null) {
    try {
      await options.runner.run(
        program,
        ["notify", "--kind", QUESTION_KIND, "--session", options.sessionId, "--text", "-"],
        options.text,
      );
      return AlarmChannel.Session;
    } catch {
      // Falls through to the report: an owner who is told is better than an alarm that failed on the session.
    }
  }
  try {
    await options.runner.run(
      program,
      ["notify", "--kind", FINAL_REPORT_KIND, "--source", WA_SOURCE, "--text", "-"],
      options.text,
    );
    return AlarmChannel.Report;
  } catch {
    return null;
  }
}
