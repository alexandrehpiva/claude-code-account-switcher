# WhatsApp Agent Assistant (optional)

Everything in `cca` works without it. It is a heavier, full package: it uses the person's own WhatsApp and comes with a panel. Recommend it to someone who wants messages on the phone; if they will not use it, it is not worth installing, because desktop notifications already cover the basics. When the `wa` command of the public project `alexandrehpiva/wa-agent-assistant` is on the `PATH` and its WhatsApp session is connected, `cca` uses it for two things:

1. **Messages to the owner** about swaps, refused or failed swaps, guard pauses and alarms (`wa notify --kind final_report --source cca --text -`, message on standard input, account labels only, never an email). A swap that `burnExpiring` or any other rule does on its own is told as information; the owner is never asked to answer, so a missed message costs nothing.
2. **Waking an agent session**: set `alarmSessionId` in `auto.json` to a Claude Code session id and an alarm goes to that session as `wa notify --kind question --session <id>`, so an agent (not the human) looks at it. Leave it empty and the alarm is a plain report to the owner.

Without `wa`, or when it is not connected or too old for `--source`, the same text is shown as a desktop notification, and when no desktop program is usable it goes to the terminal and to the log of the run. A failed notification never undoes a swap.

## Setting it up

1. Install the assistant from its repository and follow its README (the owner scans the WhatsApp QR code; an agent never does).
2. Check: `wa --help` works and `wa notify --help` lists `--source`.
3. Run `cca auto install-schedule` and `cca guard install-schedule` again, so the scheduled jobs find `wa`.
4. Another program can replace `wa` through `notify.command` in `auto.json` (argv, message on standard input).

What `cca` consumes is in `docs/INTEGRATIONS.md`. Do not install the assistant, link a phone or send a test message on the human's behalf without them asking.
