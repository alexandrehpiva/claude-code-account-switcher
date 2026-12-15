---
name: claude-accounts
description: >-
  Installs, operates, updates, diagnoses and fixes the Claude Code Account Switcher (CLI `cca`, macOS and WSL2): registry
  of Claude Code accounts, usage meter, per-account launcher, hot swap of the default login through a vault,
  unattended auto-swap on a user scheduler (launchd on macOS, see `docs/WSL.md` for WSL2), and the guard that checks each new Claude Code version, pauses swapping when something broke and
  can try to repair itself, plus an optional local router (`cca router`) that forwards Claude Code to Anthropic
  untouched and records plan-limit 429s per account. Use when the user says "cca", "claude-accounts", "switch Claude Code account",
  "swap account", "install cca", "update cca", "register a Claude Code account", "vault login", "undo the last swap", "auto-swap", "auto swap
  paused", "paused by the guard", "cca guard", "guard heal", "Claude Code updated and broke the swap", "new
  Claude Code version", "cca router", "router is down", or when a notification says the guard paused auto-swap. Do not use for the WhatsApp Agent
  Assistant itself or for session usage limits unrelated to account swapping.
---

# claude-accounts (`cca`)

A local tool (macOS, and Linux through WSL2) that keeps several Claude Code accounts, measures the usage of each, opens `claude` in the right account and swaps the account behind the **default login** (the one any `claude` started without special settings uses) without logging in again. Unattended swapping runs from the user scheduler of the platform (launchd job `com.claude-accounts.auto` on macOS, every 60 seconds by default; `docs/WSL.md` in the repository describes the WSL2 equivalent and how much of it is implemented) and, optionally, from a Claude Code `StopFailure` hook. Everything depends on **internal, undocumented** details of Claude Code, which updates often; the **guard** exists to notice that and repair itself.

Use `cca` from the `PATH`. Commands that need the source tree (`pnpm check`, `pnpm build`, the lab scripts) run inside the folder where the repository was cloned.

## Step 0 of every use: is this copy current?

Before anything else run `cca update check --json` (cheap: cached for 24 hours, silent when offline, nothing is sent anywhere, nothing updates by itself). If it says an update is available, tell the human which version and offer `cca update apply` (it refuses a dirty checkout and restores the previous build if the new one fails). Update when it is safe: no swap in progress, no guard pause under investigation. If `cca` is not installed at all, go to [`references/install.md`](references/install.md). Details, fork behaviour and failure modes: [`references/update.md`](references/update.md).

## Why this skill exists

Without it, an agent treats swapping as a stable API. It is not: the Keychain item name, the way it is written, the locks and the `oauthAccount` key are internal behaviour. A new version can change any of them, and the swap then writes the credential of one account with the identity of another (a "hybrid" account) or loses a token renewal. The failure shows up late (a token that stops working), which is why the guard checks first.

## Where to read next

| If you are going to...                                                           | Read                                                                   |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Install from zero (macOS or WSL2), register accounts, schedule, verify           | [`references/install.md`](references/install.md)                       |
| Check for and apply updates; keep this skill current                             | [`references/update.md`](references/update.md)                         |
| Know whether this machine is supported, and what to do if not                    | [`references/platform.md`](references/platform.md)                     |
| Notifications and agent wake-ups through the WhatsApp Agent Assistant (optional) | [`references/whatsapp-assistant.md`](references/whatsapp-assistant.md) |
| It breaks on this machine: fork, fix, test, offer a pull request                 | [`references/contribute-fix.md`](references/contribute-fix.md)         |
| Operate day to day (status, swap, undo, vault login, auto-swap, guard)           | [`references/operations.md`](references/operations.md)                 |
| Explain or change something that depends on Claude Code (with evidence level)    | [`references/claude-internals.md`](references/claude-internals.md)     |
| Diagnose a guard pause or a break after a Claude Code update                     | [`references/diagnose.md`](references/diagnose.md)                     |
| Run or review the self-heal (the guard's headless session)                       | [`references/self-heal.md`](references/self-heal.md)                   |

## Token usage and the app protocol

`cca usage tokens [--json]` adds up the tokens Claude Code recorded on this computer, per day, model and account (read-only; the account is `recorded`, `timeline` when estimated from the swap journal, or `unknown`).

## App protocol (for a graphical app)

If the task is to build or debug an app that drives `cca`, read `docs/APP-PROTOCOL.md` in the repository: `cca capabilities --json` first, `--json` for one document, `--events jsonl` (the app mode) for events and a structured confirmation. Never use `--events jsonl` yourself to confirm an action on the owner's behalf: it exists for an app window the owner presses; the terminal rules and the MCP rules stay the ones for agents. Errors are `{"version":1,"error":{"code","message"}}`; branch on `code`, never on the message. `cca account add` never asks for a password (the person signs in in the browser), and what `claude auth login` does without a terminal is not verified live.

## Priority, modes and why auto-swap did what it did

- `cca auto decisions --json` lists the latest decisions with a stable `reason` code each, and `cca auto status --json` shows the mode, the last decision, the week windows and any notice. Read these before guessing why the slot moved. Both are read-only.
- `cca priority start <id> --for hh:mm` keeps one account in the slot for 15 minutes to 72 hours (it swaps the real login, so it needs the human at a terminal with `--live`, or the app's button, and unattended swapping on). `cca priority status --json` reads it; `priority stop` and `priority extend --by hh:mm` end it or move its end. A swap by hand ends it. Do not start one on your own.
- `cca settings get|schema|set` has `autoMode` (`default`, `balance`), `notifyOnly`, `respectManualMinutes`, `weekExpiryEnabled` and the week windows (multiples of 5 hours, from 5, default 15). Change them only when the human asks; `cca auto simulate --with key=value` tries a value without saving it. `cca account set-auto-swap <id> on|off` keeps an account out of automatic choices.
- These settings live in `auto-modes.json` and `priority.json`, apart from `auto.json`. An older `cca` ignores them. Details and the list of codes: `docs/SMART-SWAP.md` (sections 12 to 17) and `docs/APP-PROTOCOL.md`.

## Notifications, burn expiring and the limit hook

- **Notifications work on their own.** Without any extra package `cca` shows desktop notifications (macOS, Windows through WSL, `notify-send`). `cca notify status` says which channel the next message would take and why (sends nothing); `cca notify test` sends one harmless message, with `--ask` also a dialog: run it only when the human asks. Settings are the `notify` block of `auto.json`.
- **WhatsApp is an optional, heavier package.** The [WhatsApp Agent Assistant](references/whatsapp-assistant.md) is worth recommending to someone who wants messages on their phone: it is a full package that uses the person's own WhatsApp and comes with a panel. If they will not use it, do not install it.
- **`burnExpiring` is on by default**: an account whose week is about to reset is spent to the end, without asking. Turn it off with `cca auto config --no-burn-expiring`, `CCA_AUTO_BURN_EXPIRING=0` (set it before `cca auto install-schedule` so the job keeps it) or the MCP tool `cca_setting`.
- **Limit hook** (optional, instant swap): a Claude Code `StopFailure` hook that runs `scripts/on-limit-hook.sh` from the checkout. It is plain POSIX `sh` on both platforms.
- **WSL2**: [`docs/WSL.md`](../../docs/WSL.md) was verified only in an Ubuntu container, never on a real WSL2 on Windows. Say so to the human and check each step there.

## Invariants (hold for any change)

1. **One live owner per credential.** Copying the credential of a live folder into the vault leaves the same refresh token in two places, and the first renewal on one side breaks the other. That is why `vault import --from <folder>` is refused; the way to add an account is `vault login` (an independent login).
2. **Credential and identity swap together.** The credential (the Keychain item, or `.credentials.json`) and the `oauthAccount` block of `.claude.json` make an account. One without the other is a hybrid account and a failed swap.
3. **Never rewrite `.claude.json` whole.** Read it, replace only `oauthAccount`, write to a temporary file, rename, read again to verify. Everything else (caches, counters, projects) stays as it is.
4. **No secret in logs, events, journal, notifications, commits or arguments.** On macOS, Keychain writes of `cca` items use `/usr/bin/security -i` with the command on stdin; no backend puts a secret in an argument. Logs carry account ids and a 6 character hash only.
5. **A real swap only with the human present** (`--live` plus the confirmation word), except the unattended swap the human enabled in `auto.json`. Agents, tests and self-heal never swap a real account or touch the real Keychain.
6. **A guard pause beats everything in the routine.** While paused, `cca auto --apply --unattended` swaps nothing (the authorization in `auto.json` is untouched). Only `cca guard resume` clears it, and only if the last check passed.
7. Full engineering rules: `docs/SPEC.md` in the repository (no regular expressions over natural language, nothing removed, only added).

## The guard in one paragraph

`cca guard check` (no LLM) finds the `claude` binaries (on the `PATH` and in the VS Code extension), compares the version with `~/.claude-accounts/guard.json`, and for a new version checks literal marks in the binary bytes and runs the lab scripts with fictional accounts. If it breaks, it pauses auto-swap, notifies once, and starts **one** self-heal session per version. It is run by the user scheduler (launchd `com.claude-accounts.guard`, or systemd `cca-guard` on WSL2) when the binary changes, every hour and at login.

## The router in one paragraph

`cca router` is optional. It is a loopback-only process (default port 20992, a user-scheduler job `com.claude-accounts.router` on macOS) that `cca router install` puts between new Claude Code sessions and Anthropic by writing `ANTHROPIC_BASE_URL` (and `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL`) into `~/.claude/settings.json`. It forwards to a fixed Anthropic address, passes requests and responses untouched (SSE streamed, credential never read or stored), and for a plan-limit `429` it charges the limit to the account that sent the request and records in `router.log` a reason code saying whether another account had headroom (never an account id or a credential). It never swaps; auto-swap does. Sessions opened before the install keep the old address; if the router is down, new sessions fail to connect, so the emergency exit is `cca router uninstall`. `cca guard status` shows its health and it never pauses swapping. Do not install or uninstall it on the human's real machine to "try it": `install` edits `~/.claude/settings.json` and the user scheduler.

## Never do

- Ask for or write a password, token or credential anywhere. The human logs in in the browser.
- Run `cca swap`, `cca auto --apply` or any `--live` command to "try it", or add `--live` yourself to get past a refusal.
- Run `cca guard resume` or loosen a mark or a lab verdict to make a check pass.
- Edit Keychain items (or, on Linux, the vault and slot credential files) or `~/.claude.json` by hand.
- Push, open a pull request or publish a fork without the human's explicit yes, or put a secret or personal data in any of them.
