# Integrations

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
            otherwise, or on any failure -> fallback notifier (terminal and log)
```

- `Notifier` is a port with one operation, `send(text)`, which returns the channel that handled the message (`whatsapp`, `command` or `fallback`) and throws on failure. Callers do not know which adapter is behind it. The code is in `src/notify`.
- `WhatsAppNotifier` is the adapter for the contract above. It runs the checks above, then sends. They are repeated for every notification, and `wa` is looked up again each time: no state is cached, so installing, connecting or upgrading the assistant later starts working on its own. When it fails it throws a typed error (`not-installed`, `unsupported`, `status-failed`, `not-connected`, `send-failed`) with a fixed message; the error output of `wa` is discarded.
- When `wa` is not installed, not connected, too old to support `--source`, or the send fails, the fallback adapter writes the message to the terminal (when stderr is a terminal) and to the log of the run (`auto.log` or `guard.log` for scheduled runs). The fallback counts as handled, so a situation is not notified again and nothing retries in a loop.
- The switcher works the same without the assistant. Nothing in swapping, measuring or the guard depends on a notification being delivered.

### Configuration

There is nothing to configure in the switcher for notifications. To enable them:

1. Install the WhatsApp Agent Assistant and make sure `wa` is on your `PATH`.
2. Link WhatsApp (`wa login`) and check that `wa status` reports `connected`. Use a version whose `wa notify --help` lists `--source`.
3. Run `cca auto install-schedule` and `cca guard install-schedule` again after installing `wa`, so the scheduled jobs get a `PATH` that includes it. (The jobs use the `PATH` they were installed with.) A missing `wa` is not a warning.

`cca auto config` shows the channel in use: `Notification: WhatsApp Agent Assistant when it is installed, fallback terminal/log`.

To stop WhatsApp notifications, uninstall `wa` or log it out; the messages then appear in the terminal and the log.

**Advanced override.** `notify.command` in `auto.json` (an array: program and arguments, run without a shell, message on standard input) replaces the assistant. It is not written by any command; add it by hand. A failing custom command is not replaced by the fallback: the event says `failed`. If its program is not on the `PATH` when scheduling, `install-schedule` warns, as it always did.

### Alarm when an account returns

When every account was spent and one has headroom again, the switcher raises ONE alarm with `wa notify --kind question --session <alarmSessionId> --text -` (the same call as the alarm for a failing measurement; without `alarmSessionId`, or if that fails, `--kind final_report`). The text lists the Claude Code sessions that the limit stopped: id, folder name, when they stopped, the last action (tool name and bare file name only, never content) and the command to resume. The switcher wakes nothing itself: the assistant decides, and runs the listed command only if the owner wants. The message holds no email, token or path beyond the session's folder in the resume command.

### Failure behaviour

- A failed or skipped notification **never undoes or blocks a swap.** The swap is already committed and journaled when the message is sent.
- Every attempt is recorded as an `auto.notify` or `guard.notify` event. The action is `sent` (delivered by `wa` or a custom command), `fallback` (shown in the terminal and the log) or `failed` (only with a custom command), and the `channel` field says `whatsapp`, `command` or `fallback`. The text of a `failed` event is fixed, because the error output of a program can contain its arguments.
- Notifications that describe a situation (no account with headroom, a refused swap, a guard pause) are sent once per situation, not on every run, and the fallback counts as handled, so a failure to deliver is not retried in a loop. A repeated situation is notified again only after it has ended and come back.

### Privacy

A message names accounts by their label or id, plus percentages and times. A label that contains an `@` is replaced by the account id, so an email address is never sent. No token, no credential, no path and no message from your sessions is included. The text leaves the machine only through the assistant, under its own policy and audit rules.

### Example message

```
Swapped the Claude Code account: left work-a, 91% of the week used; entered personal, 0% used.
Open conversations continue; the next message already goes through the new account.
To go back: cca swap --undo.
```
