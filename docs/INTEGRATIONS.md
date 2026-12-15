# Integrations

The switcher tells you what it does through the first channel that works, in this order: a custom `notify.command`, the [WhatsApp Agent Assistant](#whatsapp-agent-assistant) when it is installed and connected, a [desktop notification](#desktop-notifications-and-questions) made by the daemon itself, and finally the terminal and the log of the run. The assistant is optional.

## WhatsApp Agent Assistant

The Claude Code Account Switcher can tell you about what it does (an unattended swap, a refused or failed swap, a guard pause) through the WhatsApp Agent Assistant, a separate project whose command is `wa`. The switcher does not run its own WhatsApp session and does not ask for a phone number: it uses the one the assistant already has configured.

This document describes what the switcher consumes. The contract itself, including the exit codes, the `--source` label rules and the limits, is defined and maintained by the assistant, in the `docs/INTEGRATIONS.md` file of the WhatsApp Agent Assistant repository (sections "Detecting the assistant" and "Notify the account owner"). If the two ever differ, the assistant's document wins.

### What the switcher consumes

On every notification, the switcher runs these checks in order, each started without a shell and stopped after 30 seconds. Nothing is cached between notifications.

| Step | Check                                                 | Passes when                                                  | Otherwise                          |
| ---- | ----------------------------------------------------- | ------------------------------------------------------------ | ---------------------------------- |
| 1    | `wa` is found on `PATH` (same lookup as for `claude`) | the executable exists                                        | `not-installed`                    |
| 2    | `wa --version`                                        | exit code 0                                                  | `not-installed`                    |
| 3    | `wa status --json`                                    | exit code 0 and a JSON object whose `state` is `"connected"` | `status-failed` or `not-connected` |
| 4    | `wa notify --help`                                    | exit code 0 and standard output lists the `--source` option  | `unsupported`                      |
| 5    | `wa notify --kind final_report --source cca --text -` | exit code 0 (accepted)                                       | `send-failed`                      |

- **Sending.** The message is written to the standard input of the command in step 5; it is never put in the arguments, so it cannot show in `ps`. The label `cca` identifies the switcher in the message header and is the assistant's rate-limit key. The text is plain, one short paragraph, in English.
- **Success and failure.** Only exit codes decide the outcome: 0 means the assistant accepted the message, and any other code, a timeout or a missing program means it was not delivered. The error output of `wa` is never parsed for logic and is discarded.
- **Feature check.** Whether the installed version supports notifications from other tools is decided at run time by looking for `--source` in `wa notify --help`, not by comparing version numbers. A version without it is reported as `unsupported` and the fallback is used.
- **Recipient.** The assistant decides who receives the message: its own configured chat. The switcher never passes a number, and reads nothing from the assistant's configuration or session files.

### How the switcher uses it

```
unattended run / guard
        |  text
        v
   Notifier (port)  ->  channel: whatsapp | command | fallback
        |
 notify.command in auto.json?
   yes -> CommandNotifier (argv, text on stdin)
   no  -> automatic mode:
            wa on PATH? -> WhatsAppNotifier (version, status, help, then wa notify)
            otherwise, or on any failure -> OsNotifier (desktop notification)
            otherwise, or on any failure -> fallback notifier (terminal and log)
```

The channel can also be narrowed with `notify.channel` (see below).

- `Notifier` is a port with one operation, `send(text, kind?)`, which returns the channel that handled the message (`whatsapp`, `command`, `os` or `fallback`) and throws on failure. Callers do not know which adapter is behind it. The code is in `src/notify`.
- `WhatsAppNotifier` is the adapter for the contract above. It runs the checks above, then sends. They are repeated for every notification, and `wa` is looked up again each time: no state is cached, so installing, connecting or upgrading the assistant later starts working on its own. When it fails it throws a typed error (`not-installed`, `unsupported`, `status-failed`, `not-connected`, `send-failed`) with a fixed message; the error output of `wa` is discarded.
- When `wa` is not installed, not connected, too old to support `--source`, or the send fails, the desktop notification is tried (next section); when that is not available either, the fallback adapter writes the message to the terminal (when stderr is a terminal) and to the log of the run (`auto.log` or `guard.log` for scheduled runs). The fallback counts as handled, so a situation is not notified again and nothing retries in a loop.
- The switcher works the same without the assistant. Nothing in swapping, measuring or the guard depends on a notification being delivered.

### Configuration

There is nothing to configure in the switcher for notifications. To enable them:

1. Install the WhatsApp Agent Assistant and make sure `wa` is on your `PATH`.
2. Link WhatsApp (`wa login`) and check that `wa status` reports `connected`. Use a version whose `wa notify --help` lists `--source`.
3. Run `cca auto install-schedule` and `cca guard install-schedule` again after installing `wa`, so the scheduled jobs get a `PATH` that includes it. (The jobs use the `PATH` they were installed with.) A missing `wa` is not a warning.

`cca auto config` shows the channel in use: `Notification: WhatsApp Agent Assistant when it is installed, fallback terminal/log`.

### Your own program (`notify.command`)

Instead of the assistant, a program of yours can receive the notices, for example to post them to a webhook. It is the first link of the chain: when `notify.command` is set and `notify.channel` is `auto`, nothing else is tried. The value is a list (the program, then its arguments), started without a shell, with the text on its standard input; a failure is recorded as `failed` and never undoes a swap. It can be set from the desktop app (`cca settings set notify.command '["/path/to/script"]' --events jsonl`, confirmed by the owner in the app) or by editing the `notify` block of `auto.json`. The README has a fictitious example, and `docs/APP-PROTOCOL.md` has the exact rules (at most 16 items of 500 characters, an existing executable). Arguments are visible in the process list and are stored in `auto.json`, so keep secrets in a file the program reads itself.

To stop WhatsApp notifications, uninstall `wa` or log it out; the messages then appear in the terminal and the log.

**Advanced override.** `notify.command` in `auto.json` (an array: program and arguments, run without a shell, message on standard input) replaces the assistant. It is not written by any command; add it by hand. A failing custom command is not replaced by the fallback: the event says `failed`. If its program is not on the `PATH` when scheduling, `install-schedule` warns, as it always did.

### Alarm when an account returns

When every account was spent and one has headroom again, the switcher raises ONE alarm with `wa notify --kind question --session <alarmSessionId> --text -` (the same call as the alarm for a failing measurement; without `alarmSessionId`, or if that fails, `--kind final_report`). The text lists the Claude Code sessions that the limit stopped: id, folder name, when they stopped, the last action (tool name and bare file name only, never content) and the command to resume. The switcher wakes nothing itself: the assistant decides, and runs the listed command only if the owner wants. The message holds no email, token or path beyond the session's folder in the resume command.

### Failure behaviour

- A failed or skipped notification **never undoes or blocks a swap.** The swap is already committed and journaled when the message is sent.
- Every attempt is recorded as an `auto.notify` or `guard.notify` event. The action is `sent` (delivered by `wa`, the desktop or a custom command), `fallback` (shown in the terminal and the log) or `failed` (only with a custom command), and the `channel` field says `whatsapp`, `command`, `os` or `fallback`. The text of a `failed` event is fixed, because the error output of a program can contain its arguments.
- Notifications that describe a situation (no account with headroom, a refused swap, a guard pause) are sent once per situation, not on every run, and the fallback counts as handled, so a failure to deliver is not retried in a loop. A repeated situation is notified again only after it has ended and come back.

### Privacy

A message names accounts by their label or id, plus percentages and times. A label that contains an `@` is replaced by the account id, so an email address is never sent. No token, no credential, no path and no message from your sessions is included. The text leaves the machine only through the assistant, under its own policy and audit rules; the desktop channel never leaves the machine.

### Example message

```
Swapped the Claude Code account: left work-a, 91% of the week used; entered personal, 0% used.
Open conversations continue; the next message already goes through the new account.
To go back: cca swap --undo.
```

## Desktop notifications and questions

The daemon can notify you by itself, with the programs the system already has, when the assistant is not there. It is also the channel that makes `cca` useful on a machine where you will not install the assistant (a complete package that uses your own WhatsApp, with a panel, which can be heavy and useless for someone who will not use it). Everything is in `src/notify` (`os-channel.ts`, `os-scripts.ts`, `os-platform.ts`).

**Detection.** The platform comes from `process.platform`; Linux is WSL when `WSL_DISTRO_NAME` or `WSL_INTEROP` is set or `/proc/version` names Microsoft. Programs are looked up on the `PATH` on every message, never assumed from the system name; `powershell.exe` is also tried at the usual Windows folder under `/mnt/c` for a scheduled job whose `PATH` lacks the Windows folders. Native Windows is not supported (the switcher itself is not). `CCA_NOTIFY_OS=off` switches the channel off for a process.

| System | Notification (fire and forget)                                                                                           | Question (dialog with 1 to 3 buttons)                                                                                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| macOS  | `osascript` running a fixed AppleScript (`on run argv`; `display notification`)                                          | `osascript`, `display dialog ... giving up after <timeout>`                                                                               |
| WSL    | `powershell.exe` (Windows PowerShell 5.1): a toast through `Windows.UI.Notifications`, a tray balloon if the toast fails | `powershell.exe`: a Windows Forms dialog with one button per label (a `MessageBox` only has fixed button sets) and a timer that closes it |
| Linux  | `notify-send --app-name cca -- cca <text>`                                                                               | `zenity --list` (one row per button), else `kdialog --menu`; only with `DISPLAY` or `WAYLAND_DISPLAY` set                                 |

**The text is data, never code.** There is no shell anywhere (argv arrays). On macOS the script is a constant and the title and text are its `argv` items. On WSL the script is a constant passed as `-EncodedCommand` (base64 of UTF-16LE) and the title, text, button labels and timeout travel as base64 of UTF-8 JSON on standard input, so no code page or quoting can alter them; the toast puts the text in a text node, never in XML. On Linux the text follows `--`. Control and direction-changing characters are removed, notifications are cut at 500 characters, dialog text at 800 and button labels at 30 (a leading dash is dropped). The messages are produced by the program from account labels, never from interpreting natural language, and carry no email or secret.

**Hard limits.** Every desktop program runs with a timeout and is killed when it passes (15 s for a notification; the dialog timeout plus 10 s for a dialog). A failure becomes a fixed text (`no-program`, `failed`, `timed-out`); the output of the program is discarded. A desktop that fails is not an error for the switcher: the next channel (terminal and log) takes the message.

**What is a question in `cca` today.** Nothing in the switcher itself waits for a human answer: swapping is automatic, and the messages and alarms only inform. `wa notify --kind question --session <id>` is the assistant's name for an alarm that wakes an agent session; the answer goes back to that session, not to `cca`. So without the assistant there is no "question" to turn into a dialog, and alarms become desktop notifications. The dialog exists as a capability for agents and scripts: `cca notify ask` and the MCP tool `cca_ask_owner` (offered when the machine has a desktop channel; one dialog at a time, five in ten minutes, the timeout capped by `notify.dialogTimeoutSeconds`). "No answer" (timeout, window closed, no graphical session) is a normal result and the tool never waits past the timeout, so it cannot block an auto-swap run (the run never asks).

**Configuration.** The `notify` block of `auto.json`; every field is optional and `{"command": [...]}` keeps its old meaning:

```json
{
  "notify": {
    "channel": "auto",
    "kinds": { "swap": true, "refusal": true, "guardPause": true, "alarm": true },
    "dialogTimeoutSeconds": 60
  }
}
```

- `channel`: `auto` (the chain above), `whatsapp` (assistant, then terminal/log), `os` (desktop, then terminal/log) or `none` (terminal/log only). With `auto`, a `command` replaces everything else; with any other value the explicit channel wins and the command is ignored.
- `kinds`: `swap` (a swap that happened, and the wake report), `refusal` (a swap that did not happen: refused, failed, past its deadline, no account to move to, an identity problem), `guardPause` (the guard paused or resumed auto-swap), `alarm` (a failing measurement, a stopped monitor, an account that returned). `false` sends nothing but writes one line to the log. Alarms do not use `notify.command` (they never did).
- `dialogTimeoutSeconds`: 5 to 600, default 60; the default and the maximum of `cca notify ask`.

**Diagnosing.** `cca notify status` shows the preference, which kinds are on, whether the assistant is ready (and why not), the platform, the program found for the notification and for the dialog, and the channel the next message would take. `cca notify test` sends one harmless test message and tells which channel handled it, and which was planned if they differ; `cca notify test --ask` also shows a Yes/No dialog.

**Verification status.** The macOS path was run against the real `osascript` (a notification, a hostile text returned verbatim and never executed, a one-second dialog that closed itself). The Linux path was run in a container without a display: `notify-send` is found, fails without a session bus, and the message falls back to the terminal/log with exit 0; the dialog reports "no graphical session". The WSL/Windows path (the PowerShell below) has not been run on Windows: toasts from `powershell.exe` need notifications enabled for the app id used, Windows Forms needs an interactive desktop, and neither works from a service without one. If it fails there, `cca notify status` says whether `powershell.exe` was found and `cca notify test` says that the planned channel did not deliver; the scripts are constants in `src/notify/os-scripts.ts`.

The PowerShell notification (`WINDOWS_NOTIFY_SCRIPT`), read after `[Console]::In.ReadToEnd()` decodes the JSON `{title, text}`:

```powershell
[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
[void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
$nodes = $xml.GetElementsByTagName('text')
[void]$nodes.Item(0).AppendChild($xml.CreateTextNode([string]$data.title))
[void]$nodes.Item(1).AppendChild($xml.CreateTextNode([string]$data.text))
$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
# on any error: a System.Windows.Forms.NotifyIcon balloon tip with the same title and text
```

It runs as `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand <base64>`. The dialog script (`WINDOWS_DIALOG_SCRIPT`) builds a `System.Windows.Forms.Form` with one `Button` per label, a `Timer` that closes it, and prints `ANSWER <index>`, `TIMEOUT` or `DISMISSED`.
