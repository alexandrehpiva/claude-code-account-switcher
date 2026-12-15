import type { Command } from "commander";
import { failCommand } from "../app/errors.js";
import { AutoConfigStore } from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { executableFinder } from "../auto/schedule.js";
import { resolvePaths, searchPathOf } from "../core/paths.js";
import { createNotifier } from "../notify/create-notifier.js";
import { stderrTerminalWriter } from "../notify/fallback-notifier.js";
import { NotifyChannel } from "../notify/notifier.js";
import { OsChannel } from "../notify/os-channel.js";
import { osChannelFor } from "../notify/os-real.js";
import { type NotifyConfig, resolveNotifySettings } from "../notify/settings.js";
import { describeNotifyStatus, readNotifyStatus } from "../notify/status.js";
import { UserFacingError } from "../registry/user-error.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;
/** The text of the test: harmless, says that nothing was swapped, carries no account or address. */
export const NOTIFY_TEST_TEXT =
  "cca notification test: if you can read this, this channel works. Nothing was swapped.";
const ASK_TEST_QUESTION = "cca test: can you see this dialog and press a button?";
const ASK_TEST_BUTTONS: readonly string[] = ["Yes", "No"];

/** Stable codes of `notify test --json` (`errorCode`); null = delivered. */
export const NotifyTestError = {
  /** The custom `notify.command` failed. Exit 1. */
  CommandFailed: "command-failed",
  /** No channel delivered it: it only went to the terminal and the log. Exit 0, as before. */
  NotDelivered: "not-delivered",
} as const;

export interface NotifyCliDeps extends SwapCliDeps {
  readonly commandRunner?: CommandRunner;
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly writeTerminal?: ((text: string) => void) | null;
}

/**
 * `cca notify`: which channel the notifications would use on this machine (`status`), a harmless test message
 * (`test`, with `--ask` also a dialog) and a dialog with buttons for an agent or a script (`ask`).
 */
export function registerNotifyCommands(program: Command, deps: NotifyCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode } = runtime;
  const commands = deps.commandRunner ?? realCommandRunner;
  const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(deps.env));
  const osChannel = osChannelFor(deps.os, process.env, resolveExecutable);

  async function notifyConfig(): Promise<NotifyConfig | null> {
    try {
      return (await new AutoConfigStore(resolvePaths(deps.env).autoConfigFile).load())?.notify ?? null;
    } catch (error) {
      throw new UserFacingError(
        error instanceof UserFacingError ? error.message : "could not read auto.json",
      );
    }
  }

  const notify = program
    .command("notify")
    .description(
      "Notification channels: which one this machine would use (status), a harmless test message (test) and a dialog with buttons (ask). Order: notify.command, WhatsApp assistant when ready, desktop notification, terminal/log.",
    );

  notify
    .command("status")
    .description(
      "Shows which channel the next notification would take and why the others are not used (WhatsApp assistant, desktop programs). Sends nothing.",
    )
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      try {
        const status = await readNotifyStatus({
          config: await notifyConfig(),
          runner: commands,
          resolveExecutable,
          ...(osChannel === undefined ? {} : { os: osChannel }),
        });
        if (options.json === true) io.out(JSON.stringify({ version: 1, ...status }, null, JSON_INDENT));
        else for (const line of describeNotifyStatus(status)) io.out(line);
      } catch (error) {
        failCommand(
          { io, setExitCode },
          options.json === true,
          error,
          "could not read the notification status",
          1,
        );
      }
    });

  notify
    .command("test")
    .description(
      "Sends one harmless test message through the channel that would be used (it says it is a test and that nothing was swapped). With --ask it also shows a Yes/No dialog on the desktop.",
    )
    .option(
      "--ask",
      "also show a Yes/No dialog and print the answer (waits up to notify.dialogTimeoutSeconds)",
    )
    .option("--json", "stable JSON output")
    .action(async (options: { ask?: boolean; json?: boolean }) => {
      try {
        const config = await notifyConfig();
        const settings = resolveNotifySettings(config);
        const status = await readNotifyStatus({
          config,
          runner: commands,
          resolveExecutable,
          ...(osChannel === undefined ? {} : { os: osChannel }),
        });
        const notifier = createNotifier({
          runner: commands,
          settings,
          resolveExecutable,
          ...(osChannel === undefined ? {} : { os: osChannel }),
          writeTerminal: deps.writeTerminal === undefined ? stderrTerminalWriter() : deps.writeTerminal,
          // With --json the standard output is one JSON object only: the log line of the fallback goes to stderr.
          log: (line) => (options.json === true ? io.err(line) : io.out(line)),
        });
        let sentThrough: string | null = null;
        let failed = false;
        try {
          sentThrough = await notifier.send(NOTIFY_TEST_TEXT);
        } catch {
          // Fixed text: the error of a custom command may carry its arguments.
          failed = true;
        }
        const asked =
          options.ask === true
            ? osChannel === undefined
              ? null
              : await new OsChannel(osChannel).ask({
                  text: ASK_TEST_QUESTION,
                  buttons: ASK_TEST_BUTTONS,
                  timeoutSeconds: settings.dialogTimeoutSeconds,
                })
            : undefined;
        if (options.json === true) {
          io.out(
            JSON.stringify(
              {
                version: 1,
                wouldUse: status.wouldUse,
                sentThrough,
                failed,
                delivered: !failed && sentThrough !== NotifyChannel.Fallback,
                errorCode: failed
                  ? NotifyTestError.CommandFailed
                  : sentThrough === NotifyChannel.Fallback
                    ? NotifyTestError.NotDelivered
                    : null,
                ...(asked === undefined ? {} : { ask: asked }),
              },
              null,
              JSON_INDENT,
            ),
          );
        } else {
          io.out(`Channel that would be used: ${status.wouldUse}`);
          io.out(
            failed
              ? "The test message could not be sent through it (the custom notify.command failed)."
              : `Test message handled by: ${sentThrough}${
                  sentThrough === "fallback"
                    ? status.wouldUse === "fallback"
                      ? " (only shown here and in the log: no other channel is ready; run cca notify status)"
                      : ` (the planned channel ${status.wouldUse} did not deliver it: for the desktop, check that a graphical session and its notification service are running for this user)`
                    : ""
                }`,
          );
          if (asked === null) io.out("Dialog: not shown (the desktop channel is switched off).");
          else if (asked !== undefined) {
            io.out(
              asked.status === "answered"
                ? `Dialog: you pressed ${asked.answer}.`
                : `Dialog: no answer (${asked.status}${asked.detail === null ? "" : `: ${asked.detail}`}).`,
            );
          }
        }
        setExitCode(failed ? 1 : 0);
      } catch (error) {
        failCommand(
          { io, setExitCode },
          options.json === true,
          error,
          "could not run the notification test",
          1,
        );
      }
    });

  notify
    .command("ask <question>")
    .description(
      'Shows a dialog with one to three buttons on the desktop and prints the button pressed. A timeout, a closed window or no graphical session is "no answer" (exit 3); it never waits past the timeout.',
    )
    .requiredOption("--button <label...>", "button label (repeat the option, one to three)")
    .option("--timeout <seconds>", "how long to wait (default and maximum: notify.dialogTimeoutSeconds)")
    .option("--json", "stable JSON output")
    .action(async (question: string, options: { button: string[]; timeout?: string; json?: boolean }) => {
      try {
        const settings = resolveNotifySettings(await notifyConfig());
        const asked = Number(options.timeout);
        const timeoutSeconds =
          options.timeout === undefined || !Number.isFinite(asked) || asked < 1
            ? settings.dialogTimeoutSeconds
            : Math.min(asked, settings.dialogTimeoutSeconds);
        const result =
          osChannel === undefined || settings.channel === "whatsapp" || settings.channel === "none"
            ? {
                status: "unavailable",
                answer: null,
                index: null,
                detail: "dialogs are off (desktop channel disabled or notify.channel)",
              }
            : await new OsChannel(osChannel).ask({ text: question, buttons: options.button, timeoutSeconds });
        if (options.json === true) io.out(JSON.stringify({ version: 1, ...result }, null, JSON_INDENT));
        else
          io.out(
            result.answer ??
              `no answer (${result.status}${result.detail === null ? "" : `: ${result.detail}`})`,
          );
        setExitCode(result.status === "answered" ? 0 : 3);
      } catch (error) {
        failCommand({ io, setExitCode }, options.json === true, error, "could not show the dialog", 1);
      }
    });
}
