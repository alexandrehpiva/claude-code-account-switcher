# Integrations

## WhatsApp Agent Assistant

The Claude Code Account Switcher can tell you about what it does (an unattended swap, a refused or failed swap, a guard pause) through the WhatsApp Agent Assistant, a separate project whose command is `wa`. The switcher does not run its own WhatsApp session and does not ask for a phone number: it uses the one the assistant already has configured.

This document is the contract the switcher consumes. The assistant's own integration document is the authority on the commands; if the two ever differ, the assistant's document wins and this one is updated.

### Contract

| Need                        | Command                                                                     | Success                                                                      |
| --------------------------- | --------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Is the assistant installed? | `wa` found on `PATH`                                                        | the executable exists                                                        |
| Is WhatsApp connected?      | `wa status --json`                                                          | exit code 0 and a JSON object on stdout whose `state` field is `"connected"` |
| Send a notification         | `wa notify --kind final_report --text -` with the message on standard input | exit code 0 means sent                                                       |

Details:

- **Detection.** The switcher looks for `wa` on `PATH` with the same lookup it uses for `claude` (an absolute path also works). No other state is read from the assistant, and nothing is read from its configuration or session files.
- **Connection state.** `wa status --json` prints one JSON object. Only the `state` field is read. Any other value (`stopped`, `connecting`, `awaiting_login`...), a non-zero exit code, invalid JSON or a timeout means "not ready", and the switcher does not try to send.
- **Sending.** The message is written to the standard input of `wa notify --kind final_report --text -`; it is never put in the arguments (so it cannot show in `ps`). The command is started without a shell. The text is plain, one short paragraph, in English. Exit code 0 means the message was handed to WhatsApp; anything else means it was not sent.
- **Recipient.** The assistant decides who receives the message: its configured owner chat. The switcher never passes a number.
- **Timeout.** A call that does not finish within 30 seconds is stopped and counted as a failure.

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
            wa on PATH? -> WhatsAppNotifier (wa status --json, then wa notify)
            otherwise, or on any failure -> fallback notifier (terminal and log)
```

- `Notifier` is a port with one operation, `send(text)`, which returns the channel that handled the message (`whatsapp`, `command` or `fallback`) and throws on failure. Callers do not know which adapter is behind it. The code is in `src/notify`.
- `WhatsAppNotifier` is the adapter for the contract above. It checks that `wa` is connected, then sends. A new check is made for every notification, and `wa` is looked up again each time: no state is cached, so installing or connecting the assistant later starts working on its own. When it fails it throws a typed error (`not-installed`, `status-failed`, `not-connected`, `send-failed`) with a fixed message; the error output of `wa` is discarded.
- When `wa` is not installed, not connected, or the send fails, the fallback adapter writes the message to the terminal (when stderr is a terminal) and to the log of the run (`auto.log` or `guard.log` for scheduled runs). The fallback counts as handled, so a situation is not notified again and nothing retries in a loop.
- The switcher works the same without the assistant. Nothing in swapping, measuring or the guard depends on a notification being delivered.

### Configuration

There is nothing to configure in the switcher for notifications. To enable them:

1. Install the WhatsApp Agent Assistant and make sure `wa` is on your `PATH`.
2. Link WhatsApp (`wa login`) and check that `wa status` reports `connected`.
3. Run `cca auto install-schedule` and `cca guard install-schedule` again after installing `wa`, so the scheduled jobs get a `PATH` that includes it. (The jobs use the `PATH` they were installed with.) A missing `wa` is not a warning.

`cca auto config` shows the channel in use: `Notification: WhatsApp Agent Assistant (auto-detected), fallback terminal/log`.

To stop WhatsApp notifications, uninstall `wa` or log it out; the messages then appear in the terminal and the log.

**Advanced override.** `notify.command` in `auto.json` (an array: program and arguments, run without a shell, message on standard input) replaces the assistant. It is not written by any command; add it by hand. A failing custom command is not replaced by the fallback: the event says `failed`. If its program is not on the `PATH` when scheduling, `install-schedule` warns, as it always did.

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
