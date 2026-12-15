# Claude Code Account Switcher

Keep several Claude Code accounts, see how much of each is used, and move the machine's active account to one that still has headroom, without logging in again.

[![CI](https://github.com/alexandrehpiva/claude-code-account-switcher/actions/workflows/ci.yml/badge.svg)](https://github.com/alexandrehpiva/claude-code-account-switcher/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node >= 24](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](package.json)
[![Platform: macOS and WSL2](https://img.shields.io/badge/platform-macOS%20%7C%20WSL2-lightgrey.svg)](#requirements)

## What it is and why

Claude Code accounts hit usage limits: a 5 hour window and a weekly window. If you have more than one account (for example two work accounts and a personal one), you end up logging out and in by hand, or waiting for a reset while another account sits idle.

`cca` is a small command line tool for macOS and Linux (WSL2) that:

- registers your accounts and keeps a private copy of each login in the vault (the macOS Keychain on macOS; on Linux and WSL2, files readable only by your user, **not encrypted**, see [docs/WSL.md](docs/WSL.md));
- measures how much of each account's 5 hour and weekly limits is used;
- opens `claude` in the account you pick, or in the one with the most headroom;
- swaps the account behind the default Claude Code login (terminal, VS Code panel, any `claude` started without special settings) in one step, with a journal, a backup and an undo;
- can do that on its own when the active account is about to run out, using a smart rule that spends each account's limit before it resets (see [docs/SMART-SWAP.md](docs/SMART-SWAP.md));
- watches for new Claude Code versions and pauses automatic swapping if something it depends on changed.

It never needs your password or token typed anywhere: every login happens in your browser, done by you.

## Features

| Area          | What you get                                                                                                                    |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Accounts      | Registry of accounts with a work or personal class, masked identity, duplicate detection                                        |
| Usage         | 5 hour and weekly percentage, reset times and headroom per account (`cca status`)                                               |
| Launcher      | `cca run`, `cca env`, `cca vscode-setting`: run Claude Code in a given account without touching the default login               |
| Hot swap      | Credential and identity swapped together, with plan (`--dry-run`), journal, automatic restore on failure and `--undo`           |
| Folder policy | Rules such as "work folders only accept work accounts", applied to every choice and swap                                        |
| Reservations  | Hold an account for a while so another process does not take it                                                                 |
| Auto-swap     | Unattended swaps via launchd (macOS) or a systemd user timer (WSL2), plus an instant run when a limit is reported               |
| Smart swap    | Exit threshold, near-reset ceiling, consumption projection, harvesting of leftover weekly headroom                              |
| Priority      | `cca priority`: keep one account in the slot for a limited time; modes (balance, notify only), exclusions, `cca auto decisions` |
| Notifications | Desktop notifications, or messages through the optional [WhatsApp Agent Assistant](docs/INTEGRATIONS.md)                        |
| Guard         | Checks each new Claude Code version, pauses auto-swap if it broke, can try to fix itself                                        |
| Local router  | Optional loopback forwarder: passes Claude Code traffic to Anthropic untouched and logs plan-limit 429s per account             |

## Requirements

- macOS (the vault uses the Keychain through `/usr/bin/security`, schedules use launchd) or Linux through WSL2 with Ubuntu (the vault is unencrypted `0600` files, schedules use systemd user units, so systemd must be on; [docs/WSL.md](docs/WSL.md) says what is implemented and what was verified). Native Linux and native Windows are not supported.
- Node.js 24 or newer
- git
- [pnpm](https://pnpm.io) 11 (only to build from source)
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude` on your `PATH`)
- Optional: the [WhatsApp Agent Assistant](docs/INTEGRATIONS.md) (`wa` on your `PATH`) for notifications

## Install

One command (macOS and WSL2). It clones into `~/.local/share/claude-code-account-switcher`, builds, puts `cca` in `~/.local/bin` and links the Claude Code skill; it never logs in or touches your Claude Code login:

```sh
curl -fsSL https://raw.githubusercontent.com/alexandrehpiva/claude-code-account-switcher/main/scripts/install.sh | sh
```

Settings: `CCA_REPO_URL` (install a fork), `CCA_INSTALL_DIR`, `CCA_BIN_DIR`, `CCA_SKILLS_DIR`, `--no-skill`. Check for new releases with `cca update check` and update with `cca update apply` (nothing updates by itself; the check is cached, silent offline and sends nothing anywhere).

From source:

```sh
git clone https://github.com/alexandrehpiva/claude-code-account-switcher.git
cd claude-code-account-switcher
pnpm install --frozen-lockfile
pnpm build
npm link            # puts `cca` on your PATH (or: pnpm link --global)
cca --help
```

From a release package:

```sh
npm i -g ./claude-code-account-switcher-<version>.tgz
cca --help
```

Auto-swap and the guard run from the built `dist/` folder (`cca update apply` rebuilds it), so run `pnpm build` again after you update the sources.

## Quick start

Before you start, leave Claude Code idle (no answer in progress) and know which account is logged in right now. The examples use the fictional ids `work-a`, `work-b` and `personal`.

1. Store the account that is logged in now (reads it from the default login):

   ```sh
   cca vault import work-a --from slot --live
   ```

2. Log in to each of the other accounts. `cca` opens the Claude login in a temporary folder; sign in in the browser with the right account:

   ```sh
   cca vault login work-b --live
   cca vault login personal --live
   ```

3. Mark the class of each account and write the default folder policy:

   ```sh
   cca accounts set-class personal personal
   cca policy init
   ```

4. Optional, needed for auto-swap: let `cca` measure accounts that are parked in the vault. A parked account has no live login to ask, so give it a measurement folder, a second independent login of the same account:

   ```sh
   CLAUDE_CONFIG_DIR=~/.cca-measure/work-b claude auth login    # sign in with work-b in the browser
   cca discover --folder ~/.cca-measure/work-b --save
   ```

   `cca` recognises both entries as the same real account and measures it through the folder.

5. Check what was stored and how much each account has used:

   ```sh
   cca vault list
   cca status --live
   ```

6. Rehearse a swap without touching anything, then do the first real one while you watch:

   ```sh
   cca swap work-b --dry-run
   cca swap work-b --live        # type the confirmation word when asked
   claude auth status            # shows the new account
   cca swap --undo --live        # go back
   ```

Commands that touch your real login (`--live`) need an interactive terminal, you present, and the confirmation word.

## Usage

| Command                                                                                 | What it does                                                                                                                   |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `cca status [--live] [--json]`                                                          | Usage, headroom, active account and vault state of each account. `--live` measures now, otherwise it uses the cache.           |
| `cca accounts list`                                                                     | Lists the registered accounts.                                                                                                 |
| `cca accounts set-class <id> work\|personal`                                            | Sets the class that the folder policy uses.                                                                                    |
| `cca discover --folder <dir...> [--default-slot] [--save]`                              | Reads the identity (only the `oauthAccount` key) of account folders.                                                           |
| `cca policy init [--force]` / `show` / `check <folder> <id>`                            | Writes the default policy, shows it, tells whether an account may use a folder.                                                |
| `cca choose <folder>`                                                                   | Says which account to use for a folder and why the others were left out.                                                       |
| `cca reserve <id> [--minutes N]` / `cca release <id>`                                   | Holds or frees an account.                                                                                                     |
| `cca run [--account <id> \| --auto] -- claude`                                          | Runs a command in an account (sets `CLAUDE_CONFIG_DIR`); `--auto` picks the best one.                                          |
| `cca env <id>`                                                                          | Prints shell lines: `eval "$(cca env work-a)"`.                                                                                |
| `cca vscode-setting <id> [--folder <dir>] [--write]`                                    | Prints the VS Code settings snippet for a folder.                                                                              |
| `cca vault login <id> --live`                                                           | New independent login, stored in the vault.                                                                                    |
| `cca vault import <id> --from slot --live`                                              | Stores the account that is logged in on the default login.                                                                     |
| `cca vault list`                                                                        | Vault contents: who is active, who is parked.                                                                                  |
| `cca swap <id> --dry-run`                                                               | Prints the swap plan; your login and the vault are not touched.                                                                |
| `cca swap <id> --live`                                                                  | Swaps the default login to that account.                                                                                       |
| `cca swap --undo --live`                                                                | Reverts the last swap.                                                                                                         |
| `cca swap-log [--json]`                                                                 | Journal of every swap, without secrets, with who triggered it (`origin`).                                                      |
| `cca auto [--measure] [--apply --live]`                                                 | Decides whether the active account should be swapped and shows the plan; `--apply` executes it.                                |
| `cca auto enable \| disable \| config \| simulate`                                      | Sets the parameters, turns unattended swaps off (on by default) or on again, shows the settings, previews the next decision.   |
| `cca auto install-schedule \| uninstall-schedule`                                       | Adds or removes the scheduled job (launchd agent or systemd timer).                                                            |
| `cca wake list \| run [--force] [--dry-run] \| clear`                                   | Sessions a limit stopped: what is on record, wake them after a swap (see [Waking stopped sessions](#waking-stopped-sessions)). |
| `cca guard check \| status \| resume \| heal \| install-schedule \| uninstall-schedule` | Version watcher.                                                                                                               |
| `cca notify status \| test \| ask`                                                      | Which channel notifications take, a test message, a dialog with buttons (see [Notifications](#notifications)).                 |
| `cca usage tokens [--from <day>] [--to <day>] [--timezone <zone>] [--no-scan] [--json]` | Tokens per day, model and account from the local Claude Code records (see [Token usage](#token-usage)).                        |
| `cca capabilities [--json]`                                                             | Version, app-protocol version and features (see [App protocol](#app-protocol-for-graphical-apps)).                             |
| `cca account add \| rename \| set-class \| remove`                                      | Accounts for apps, with JSON and events (see [docs/APP-PROTOCOL.md](docs/APP-PROTOCOL.md)).                                    |
| `cca settings get \| set \| schema [--json]`                                            | Reads and changes auto-swap, wake and notification settings with validation.                                                   |
| `cca update check \| apply \| config`                                                   | Looks for a newer release and updates a clean checkout when you ask.                                                           |
| `cca router install \| status \| start \| stop \| uninstall \| serve`                   | Optional local router for Claude Code (see [Local router](#local-router)).                                                     |

Example of a decision without applying it:

```
$ cca auto --measure
Active account work-a is at 95% of the weekly window. Swapping to personal, which has headroom.
  1. take the exclusive cca lock and check there was no recent write to the slot
  ...
Nothing was swapped. To execute, run again with --apply (and --live, with you present).
```

Every decision is also appended to `~/.claude-accounts/events.jsonl` (one JSON line per event, no secrets). The file rotates at 5 MB (three rotated files are kept) and repeated identical `keep` decisions are written at most every 30 minutes; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#retention).

## App protocol (for graphical apps)

A graphical app can drive `cca` as a process. `cca capabilities --json` lists what this version offers. `--json` gives one JSON document, and a failure is always `{"version":1,"error":{"code","message"}}` on stdout with a non-zero exit code. `--events jsonl` (the **app mode**) prints one event per line and reads the owner's confirmation from standard input: the app shows a button, and `cca` acts only on an answer bound to that question. It exists on `swap`, `account add|rename|set-class|set-auto-swap|remove`, `settings set`, `auto enable|disable`, `policy set` and `priority start|stop|extend`, is never the default, and is never used by hooks, schedulers, the router or `cca mcp`. The terminal lock (`--live` and the typed word) is unchanged. Read what the app mode protects, and what it does not, in [docs/adr/0001-app-mode-confirmation.md](docs/adr/0001-app-mode-confirmation.md); every command, event and error code is in [docs/APP-PROTOCOL.md](docs/APP-PROTOCOL.md).

## Token usage

`cca usage tokens` adds up the tokens Claude Code recorded on this computer, per day, model and account, from the session files (`~/.claude/projects` and the folder of each registered account). It reads only metadata and counters (model, time, token counts, request id, account hash), never the text of a conversation, and keeps an incremental cache in `~/.claude-accounts/usage-tokens.json`: the first run reads everything, the next ones read only what was appended, and the totals of days Claude Code already deleted stay. Each response is counted once even when a resumed session copied it into another file.

```
cca usage tokens --from 2026-12-01 --to 2026-12-07 --json
```

Which account a response belongs to is never guessed: `recorded` is measured (the session wrote the account hash, or the file is in that account's own folder), `timeline` is estimated from the swap journal (who held the default login at that moment), and `unknown` is the rest (before the first journal entry, or an account that is not registered). The report gives the share of each, by tokens. Limits: only this computer; a response in progress during a swap, or a `/login` that `cca` did not see, can land on the wrong account in the estimated part.

The `--json` document has `version`, `generatedAt`, `from`, `to`, `timeZone`, `coveredSince`, `attribution` (`recorded`, `timeline`, `unknown`, each with `responses`, `tokens` and `percent`), `scan` and `buckets`. A bucket is one day, account (`null` = none), model, speed (`fast`), region (`inferenceGeo`) and attribution, with `responses`, `inputTokens`, `outputTokens`, `cacheWrite5mTokens`, `cacheWrite1hTokens`, `cacheReadTokens` and `webSearchRequests`. Days are counted in `--timezone` (default: this computer's).

## Auto-swap

Automatic swap is on by default: with no `auto.json`, `cca` swaps accounts by itself when the one in use nears its limit. What runs it is the schedule below (or the Claude Code limit hook), so install the schedule once; nothing else has to be enabled. To turn it off, run `cca auto disable` (it writes `auto.json` with swapping off; `cca auto enable` turns it back on, and sets the parameters). A file that says off is never switched on by `cca`, and a guard pause beats everything. The first scheduled run tells you once that it is on, and `cca auto status` warns while there is no file. See [docs/adr/0003-auto-swap-on-by-default.md](docs/adr/0003-auto-swap-on-by-default.md).

```sh
cca auto enable [--threshold 90] [--authorized-by "note"]   # sets parameters; also turns it on again after disable
cca auto disable                 # turns automatic swap off (persists in auto.json)
cca auto install-schedule        # scheduled tick every 60 seconds; --every changes it (minimum 30)
cca auto config                  # shows the authorization and parameters
cca auto status                  # last scheduled tick, next check; warns when the monitor is silent
cca auto simulate                # what it would do now and why; changes nothing
cca auto simulate --scenario parallel-agents   # also: burn-expiring, near-ceiling, blocked, incident-90-to-100, pro-exhausting, rising-43, incident-all-blocked-then-restore, candidate-ignored-before-block, pro-burst-after-swap, priority-hold, priority-relay, priority-return, priority-week-exhausted, priority-expired (fictional accounts)
cca auto decisions --json        # the latest decisions with the code of each reason, newest first
cca auto simulate --with harvestWeekHours=10   # what it would decide with a setting changed; saves nothing
```

Turn it off with `cca auto disable` (the schedule keeps running but does nothing) and remove the job with `cca auto uninstall-schedule`. Undo the last swap with `cca swap --undo --live`.

The goal is to swap before the limit is hit, not after:

- **Projection.** From the recent measurements it computes how fast each window fills (the largest of the short-term, long-term and burst rates, times a safety factor of 1.25 for agents that start between measurements) and leaves when the projection reaches 97% (100% minus a 3% margin) within 10 minutes, or reaches 100% before the window resets.
- **Ceiling.** Any window at or above 97% leaves at once, even right after another swap. At 99.6% the best alternative is chosen on that very check.
- **Capacity.** Percentages of different plans are not the same number of tokens, so the destination is chosen by how long it would last under the current load (its runway), not by percentage alone. A destination that would run out in under 15 minutes is passed over for one that lasts; if none does, the longest is used and the notification says how long it will last. An exit at the threshold, or an account about to run out, is not held by the minimum interval between swaps.
- **Blocked.** A blocked active account is swapped immediately, skipping the minimum interval between swaps and the wait for the next check, as soon as an account with headroom exists. If the blocked account no longer answers the usage command, the last measurement that showed it at the ceiling is used.
- **Adaptive checks.** The scheduler ticks every 60 seconds; each run decides from `nextCheckAt` in `auto-state.json` whether to measure or exit at once. The wait is 30 seconds near an exit or when usage rises fast, and up to 300 seconds when idle; a scheduled run measures for real but never twice within 30 seconds. Frequent measurement runs `claude -p /usage` more often, so `--check-min-seconds`, `--min-measure-seconds` and `--every` let you trade reaction time for load.

- **Burn expiring.** On by default: an account whose week resets within 15 hours is used to its limit, ignoring the threshold. When its 5 hour window blocks, another account takes over, and it comes back when the window reopens, until the week resets. It never asks you anything. Turn it off with `cca auto enable --no-burn-expiring`, `cca auto config --no-burn-expiring`, `CCA_AUTO_BURN_EXPIRING=0` or the `cca_setting` MCP tool. The window is a multiple of 5 hours, from 5, with no maximum (`harvestWeekHours` and `nearResetWeekHours`; it was 12 hours, and a saved 12 becomes 15 once, with a notice). `cca settings set weekExpiryEnabled false` turns off the whole use of a week about to expire, the burn and the harvest of another account's leftover.
- **Balance mode (opt-in).** `cca settings set autoMode balance`, or `CCA_AUTO_MODE=balance` for one process (the variable wins over the setting), keeps the accounts at a similar load and leaves room in both windows, instead of using one up to the threshold. It keeps every hard limit and the burn above, and changes nothing while the mode is `default`. See `docs/SMART-SWAP.md`, section 11. A simulator for tuning the decisions lives in `tools/sim` (`pnpm sim`).

Each of these has a flag on `cca auto enable` (`--ceiling`, `--safety-margin`, `--projection-safety-factor`, `--check-min-seconds`, `--check-max-seconds`, and more) and is shown by `cca auto config`. The formulas, defaults and examples are in [docs/SMART-SWAP.md](docs/SMART-SWAP.md).

Each run syncs with the default login, measures usage, decides, and swaps if needed. A manual or non-urgent swap is refused while something wrote to the default login in the last 10 seconds (a running Claude Code may be renewing its token); the run retries up to 4 times, 15 seconds apart. An urgent swap (the account is blocked, at the ceiling, projected to run out or at the threshold) uses a 2 second window and keeps retrying with a short backoff for up to 5 minutes, and only one process delivers a swap at a time (see [docs/SMART-SWAP.md](docs/SMART-SWAP.md), section 9).

To react the moment a limit is hit, add a Claude Code `StopFailure` hook that runs [scripts/on-limit-hook.sh](scripts/on-limit-hook.sh) (it does two things in the background and never holds Claude Code up: it hands the event JSON to `cca wake record`, which notes the stopped session, and it launches `cca auto --apply --unattended --limit-hit`; that run measures fresh and ignores both the wait for the next check and the minimum interval between swaps):

```json
{
  "hooks": {
    "StopFailure": [
      {
        "hooks": [
          { "type": "command", "command": "/path/to/claude-code-account-switcher/scripts/on-limit-hook.sh" }
        ]
      }
    ]
  }
}
```

Put this in `~/.claude/settings.json`. Remove the hook to turn the instant run off. If you installed the hook before the wake feature existed, nothing has to change in `settings.json`: the script is the same file, and an updated checkout (plus `pnpm build`) is enough.

### Priority and modes

A priority keeps one account in the slot for a limited time, over the normal rule. It needs unattended swapping to be on. If the account's 5 hour window fills, the normal rule uses another account and the priority comes back when the window reopens; it ends at the deadline, when the week runs out, when the login stops working, or when you swap by hand.

```sh
cca priority start work-b --for 05:00      # 00:15 to 72:00; swaps it in now and holds it
cca priority status --json                 # phase, time left, where the slot is while it relays
cca priority stop                          # also: cca priority extend --by 01:00
```

Modes and variants are plain settings (`cca settings get`, `cca settings set`): `autoMode` (`default` or `balance`), `notifyOnly` (decide and tell what it would swap, without swapping), `respectManualMinutes` (do not undo a swap you made by hand for that many minutes, unless the account blocks) and `weekExpiryEnabled`. `cca account set-auto-swap work-c off` keeps an account from ever being chosen as an automatic destination; it stays usable by hand and by a priority. All of it lives in `auto-modes.json` and `priority.json`, apart from `auto.json`, so an older `cca` keeps working. See [docs/SMART-SWAP.md](docs/SMART-SWAP.md), sections 12 to 17, and [docs/adr/0002-priority-and-modes.md](docs/adr/0002-priority-and-modes.md).

### Effective slack and precision

The goal is to spend every account up to about 99% before its reset, without the active one ever running out. The swap threshold (85% by default) is where the active account leaves; the other accounts are ranked by how much they can really spend, with the soonest-expiring quota first (use it or lose it).

Effective slack combines the two windows, in 5 h points:

```
five       = (100 - 5h used) + (100 if the 5 h window resets within fiveHourRenewalMinutes)
weekInFive = (100 - week used) / weekPerFiveHourPoint
slack      = min(five, weekInFive)      # the binding window decides
```

An account at 5 h 10% / week 97% has 3 real week points (about 20 five-hour points) and is not a destination; one at 5 h 80% resetting in 20 min with the week at 30% has more than 100 points. `weekPerFiveHourPoint` defaults to 0.15 (measured: +80 points of 5 h cost +13 of the week) and is learned per account from the history when it has at least 10 points of 5 h rise. The same value, in the binding window's own percent, is the minimum headroom a destination needs.

Precision: `claude -p /usage` prints whole percents, so a reading of 99% means 99.0 to 99.99 and is treated as at the ceiling. Header and statusline sources keep their fraction (for example 99.5) and the projection uses it; no file in the default setup writes header captures, so decisions run on whole percents today.

### Waking stopped sessions

When an account hits its limit, every Claude Code session on it stops, and swapping the login does not restart them. `cca` keeps track of them and brings them back:

1. The `StopFailure` hook calls `cca wake record`, which stores the session id, the folder, the transcript path, the `claude` process id, the account that was active and the time in `~/.claude-accounts/stalled-sessions.json` (mode 0600; no conversation text; one entry per session, 50 at most, forgotten after 24 h).
2. After a committed swap, and also when the active account is back within its limit while sessions from an earlier account are still waiting, the auto run wakes the sessions whose account differs from the active one. `cca wake run [--force] [--dry-run]` does the same by hand (`--force` also takes sessions that stopped on the account that is active now); `cca wake list` shows what is on record and `cca wake clear` forgets it. Each wake is a `wake.run` event with counts.
3. What "wake" means is `wake.mode` in `auto.json` (shown by `cca auto config`, set with `cca auto enable --wake-mode ...`):
   - `notify` (the default): one message through the usual notifier that lists the sessions (folder name and age, nothing else) and asks you to send "continue" in each.
   - `resume`: a session whose process is gone is also resumed with a detached `claude --resume <id> -p "<wake.prompt>"` in its folder, with the credential of the account that is now active (`CLAUDE_CONFIG_DIR` is removed from its environment) and a 15 minute timeout.
   - `off`: nothing is woken.

   `wake.prompt` (default `continue`) and `wake.maxSessions` (default 5 per run; the rest go on the next run) complete the block.

**The limit.** `cca` cannot type into a terminal where a session is still open: a second `claude --resume` on the same session would corrupt the conversation. So a session whose process is still alive (or whose process id is unknown) is only notified, even in `resume` mode; you send "continue" yourself. Only closed sessions are resumed automatically. A session that stopped on the account that is still active is left alone unless you use `--force`.

**Smart swap.** The rule aims to use as much of every account's limit as possible. In short:

- with the reset of the window that holds the active account near, it keeps using it until about 98%;
- with the reset far away, it leaves at the threshold (85%) so more than one account keeps headroom;
- if the recent pace says the account will run out soon, or any window reaches the 97% ceiling, or the account is blocked, it leaves at once, before the limit is hit;
- leftover weekly headroom that expires within hours (12 h by default) is spent first and then control returns to the original account;
- among destinations, the headroom that expires first comes first.

The full algorithm, parameters and rationale are in [docs/SMART-SWAP.md](docs/SMART-SWAP.md).

Logs: `~/.claude-accounts/auto.log` (scheduled runs), `~/.claude-accounts/events.jsonl` (decisions, swaps, notifications, wakes), `cca swap-log` (journal). Every decision, swap and notification event, every journal and every `auto.log` line carries an `origin` that says who triggered it: `scheduled` (the scheduled job), `limit-hook` (the `StopFailure` hook), `manual-auto` (`cca auto` run by hand), `manual-swap` (`cca swap`, `--undo`, `--restore`), `client` (`cca limit-hit`, see below) or `external` (a switch of the default login that `cca` did not make, such as a `/login`; it is an `auto.swap` event with action `detected`). Files written before this field existed simply have none.

## Integrating a client (for example an assistant)

A program that runs `claude -p` as a process (a WhatsApp assistant, a bot, a script) needs two things from `cca`: to know which account is active and which ones have room, and to ask for a swap the moment it gets a limit error. Both calls are stable, print no secret and never need a token.

**Read the active account and the room.** `cca status --json` prints one object (`version: 1`) in about 0.2 s and spends no tokens (it reads the cache; `--live` measures). Fields a client may rely on; new fields may be added, these will not change name or type:

- `slot.activeAccountId`: the account in the default slot now (string, or null when the vault does not know); `slot.changedAt`: ISO time of the last swap, or null.
- `accounts[]`: `id`, `configDir` (string or null), `state` (`available`, `blocked`, `unmeasured` or `no-login`), and `usage` with `measured` (boolean), `measuredAt` (ISO), `fiveHourPercent`, `weeklyPercent` and `headroomPercent` (number or null), `blocked` (boolean) and `blockedUntil` (ISO or null).

**Ask for an immediate swap.** `cca limit-hit --json` does the same as `cca auto --apply --unattended --limit-hit`: it measures fresh, ignores the minimum interval between swaps, respects the authorization given with `cca auto enable`, delivers one swap at a time (run lock) and then wakes stopped sessions. Its origin in events, journals and `auto.log` is `client`. Add `--session <id>` to record the session that stopped (its id and the current folder, never any content) so it is woken after the swap. It prints one JSON line:

```text
{"version":1,"action":"swap","reason":"exit-blocked","swapped":true,"from":"personal","to":"work-b","activeAccountId":"work-b","firstReturnAt":null,"message":"Swapped the active account from personal to work-b. Launch the process again."}
```

`action` is `swap`, `keep`, `wait` (every account is limited; `firstReturnAt` is when the first one comes back), `error` or `disabled`. Exit code `0` when `cca` decided (even if it did not swap), `1` when the swap failed and was reverted, `2` when unattended swapping is not authorized (`disabled`). With notify-only on, a swap that was due is not made: the answer is `swap` with `swapped` false, `notifyOnly` true (the field is only there then) and a message saying so; it is not reported as another run delivering it. Without `--json` it prints one short sentence.

**Which credential to use.** Always the default slot's: launch `claude` without `CLAUDE_CONFIG_DIR`. `cca` changes the credential in that slot, so after a swap it is enough to launch the process again; there is no per-account folder to follow.

## Notifications

`cca` can tell you about each unattended swap, about a refused or failed swap, and about a guard pause. It does this through the [WhatsApp Agent Assistant](docs/INTEGRATIONS.md): if the `wa` command is on your `PATH` and its WhatsApp session is connected, and its `wa notify --help` lists the `--source` option, the switcher sends a short text with `wa notify --kind final_report --source cca --text -` (message on standard input). There is nothing to configure: it does not ask for a phone number or start another session, and `cca auto config` shows `Notification: WhatsApp Agent Assistant when it is installed, fallback terminal/log`.

If `wa` is missing, not connected, too old for `--source` or fails, `cca` shows the message as a desktop notification instead, made by the daemon itself (macOS `osascript`, WSL `powershell.exe` with a Windows toast, Linux `notify-send`), and when no desktop program is usable, in the terminal and in the log of the run. The WhatsApp assistant is optional: it is a complete package that uses your own WhatsApp, has a panel and can be heavy for someone who will not use it. The order is: `notify.command`, WhatsApp (installed and connected), desktop notification, terminal/log. A failed notification never undoes a swap.

`cca notify status` shows which channel the next message would take and why the others are not used (nothing is sent), `cca notify test` sends one harmless test message (`--ask` also shows a Yes/No dialog), and `cca notify ask "Swap now?" --button Swap --button Wait` shows a dialog with one to three buttons and prints the one pressed. A timeout, a closed window or a machine without a graphical session is "no answer" (exit 3), never a hang. The `notify` block of `auto.json` is optional and all of its fields are optional: `channel` (`auto`, `whatsapp`, `os`, `none`), `kinds` (`{"swap": true, "refusal": true, "guardPause": true, "alarm": true}`; `false` silences one kind, it still goes to the log) and `dialogTimeoutSeconds` (5 to 600, default 60). On WSL the Windows side is reached through `powershell.exe`; that part has not been run on a real WSL2 yet, so run `cca notify test` there and open an issue with the output of `cca notify status` if it does not show. Messages carry account labels only, never email addresses. After installing `wa`, run `cca auto install-schedule` and `cca guard install-schedule` again so the scheduled jobs can find it. To send the notices somewhere else, such as a webhook, see [Sending notices to your own program](#sending-notices-to-your-own-program). What `cca` consumes is described in [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md), which points to the assistant's own integration document.

### Sending notices to your own program

The notices are not tied to WhatsApp. When `notify.command` is set (and the channel is `auto`), every notice goes to that program instead of WhatsApp and the system notification: the text arrives on its standard input, and the program is started without a shell, so nothing in its arguments is interpreted. To point notices at a webhook, write a small script. This one is fictitious; replace the address with your own:

```sh
#!/bin/sh
# ~/bin/cca-notice-to-webhook
curl -fsS -X POST -H 'Content-Type: text/plain' --data-binary @- https://example.invalid/hook
```

Make it executable (`chmod +x ~/bin/cca-notice-to-webhook`), then add it to the `notify` block of `auto.json`:

```json
{ "notify": { "command": ["/home/you/bin/cca-notice-to-webhook"] } }
```

The desktop app does the same from its notification settings (`cca settings set notify.command '["/path/to/script"]' --events jsonl`, which asks you to confirm in the app). In a terminal that command is refused, as turning on unattended swapping is: you edit `auto.json` yourself. `cca settings set notify.command null` clears it and brings the usual chain back. `cca notify test` checks the whole thing and prints `Test message handled by: command`; with `--json` it also gives `delivered` and an `errorCode`.

The program is a list: an absolute path or a bare name found on the `PATH`, then up to 15 arguments of at most 500 characters each. If it fails, the swap is not undone and the failure is recorded. Do not put a token in the arguments: they are visible to anyone who lists the processes of the machine while the program runs, and they are saved in `auto.json` (readable by you only). Keep the address with its token in a file only you can read and let the script pass that file to `curl` with `--config` (a line `url = "..."` in it), which keeps it out of the process list.

## MCP server for agents

`cca mcp` serves a Model Context Protocol server on stdio so an agent can swap accounts in an emergency without the typed confirmation of `cca swap --live` (which stays as it is in the terminal). The safety is in the tools, not in a word to type:

- `cca_status` measures every account now (5 h, week, headroom, whether the login works) and shows which could receive the slot.
- `cca_recommend` names the best destination.
- `cca_swap` (`requestedBy` required, optional `to`, `dryRun`, `waitSeconds`) swaps only to a registered account measured now in **both** windows with real headroom. It makes the same backup and identity check as the terminal, retries while open sessions write the slot, writes `requestedBy` into the journal, tells the owner through `wa notify` on every swap, and allows at most three swaps in ten minutes.
- `cca_undo` goes back to the account that was left.
- `cca_setting` reads or changes one auto-swap setting, `burnExpiring` (`requestedBy` required to change it; journaled and told to the owner; it cannot authorize auto-swap or change anything else).

Register it with `claude mcp add cca -s user -- cca mcp`.

When the active account cannot be measured for `unmeasuredSwapRounds` runs in a row (default 3), the auto-swap moves to an account measured in both windows. It also raises an alarm, once per situation, through `wa notify` when measuring keeps failing or the active account is past the threshold without a swap. Set `alarmSessionId` in `auto.json` to wake an agent session (`--kind question --session <id>`); otherwise the owner gets a plain report.

## Guard

Swapping accounts depends on internal details of Claude Code (the Keychain item name on macOS, `~/.claude/.credentials.json` on Linux, how it writes credentials, its locks, the `oauthAccount` key), and Claude Code updates often. The guard checks every new version before auto-swap trusts it. If something broke, it **pauses auto-swap** and can try to repair the code itself.

It is not a daemon: a scheduled job that runs for a few seconds, when the `claude` binary or the VS Code extensions folder changes, every hour and at login (a launchd agent on macOS, systemd user units on WSL2). On Linux the Keychain checks are skipped, and `cca guard status` lists them. The routine check does not use an LLM.

```sh
cca guard check [--force] [--no-heal] [--json]
cca guard status
cca guard resume                     # only works if the last check passed
cca guard install-schedule           # or uninstall-schedule
```

The lab checks run from the installed package (the compiled scripts ship in `dist/guard/lab`); the self-heal needs a source checkout of this repository. Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and [skills/claude-accounts/references/self-heal.md](skills/claude-accounts/references/self-heal.md).

## Local router

The router is optional and off by default. It is a small always-on process that listens on `127.0.0.1` only (port `20992` unless you choose another) and sits between Claude Code and Anthropic:

- it forwards every request to `https://api.anthropic.com`, with the client's headers and body untouched (the OAuth credential Claude Code sends passes through without being read, stored or logged), and streams the response back without buffering, so server-sent events arrive as they are produced;
- for the two message endpoints (`POST /v1/messages` and `/v1/messages/count_tokens`) it also looks at the response headers. When Anthropic answers `429` because the **plan** limit (5 hour or weekly window) is reached, it attributes that limit to the account that **sent** the request, even if a swap moved another account into the default slot while the request was in flight, and records a decision in `router.log`: `plan-limit-slack-available` (another account has headroom), `plan-limit-no-slack-passthrough` (none has) or `plan-limit-undecidable` (`cca` cannot tell). A burst `429` without the plan headers is recorded as `rate-limit-not-plan`;
- in every case the response reaches Claude Code exactly as Anthropic sent it. The router never changes a status, header or body, and it never swaps accounts: auto-swap still decides that (see [docs/SMART-SWAP.md](docs/SMART-SWAP.md));
- if Anthropic cannot be reached it answers `502` with a short JSON error in Anthropic's error format.

```sh
cca router install [--port N]   # starts it as a user service, waits for it, then points new sessions at it
cca router status [--json]      # up or down, last decision, installed in settings.json, scheduled
cca router start | stop         # start or stop the service
cca router uninstall            # restores settings.json and removes the service (the emergency exit)
```

`install` writes the user service (launchd agent `com.claude-accounts.router` on macOS, systemd unit `cca-router.service` on WSL2; it restarts the router if it dies and starts it at login), waits until the router answers, and only then adds `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>` and `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` to the `env` block of `~/.claude/settings.json`, after saving a backup of the file. The second variable makes Claude Code treat the router address as Anthropic itself; without it the client sends a reduced set of headers and body fields ([docs/lab/router/RESULTS.md](docs/lab/router/RESULTS.md)). `uninstall` puts back exactly what was there before (keys you changed after the install are left alone) and unloads the service.

**Safety.** The router accepts connections from the local machine only, refuses any request that carries an `Origin` header or a `Host` other than `127.0.0.1:<port>` or `localhost:<port>`, accepts only relative request paths, and has a fixed destination: nothing in a request can choose where it is forwarded, so it cannot be used as an open proxy. It stores no credential. Its files (`router.log`, `router-state.json`) hold times, routes, reasons and paths only, never headers, bodies or tokens. Details are in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).

**Limits and risks.**

- Claude Code reads the API address once, when a session starts. Sessions opened **before** the install keep talking to Anthropic directly and ignore the router; sessions that started **after** the install keep pointing at the router even after an uninstall, until they are reopened.
- While the router is installed it is in the path of every new session. If it is down, new sessions fail to connect. The scheduler (launchd or systemd) restarts it, and `cca guard status` shows its health (it never pauses swapping). The emergency exit is `cca router uninstall`; if the command itself is not available, delete the two `env` lines from `~/.claude/settings.json` by hand.
- It adds one local hop per request. It does not change what Anthropic sees: the headers, body and credential are the client's own.
- If you already set your own `ANTHROPIC_BASE_URL`, `install` tells you; the router forwards to Anthropic, not to your address, and `uninstall` gives yours back.

## How it works

```
 cca (CLI)
   |
   +-- registry / meter / policy      who the accounts are, how much each used, which may use a folder
   +-- launcher                       run claude in the chosen account (CLAUDE_CONFIG_DIR)
   +-- swap + keychain                vault, hot swap, journal, restore, undo
   +-- auto + integration             decision rule, unattended run, events
   +-- guard                          version checks, pause, self-heal
   +-- router                         optional loopback forwarder to Anthropic, plan-limit attribution
```

Each account is a credential (a Keychain item on macOS, a `.credentials.json` login on Linux) plus an identity (the `oauthAccount` key in `~/.claude.json`). The vault keeps one copy per account (in your Keychain, or on Linux in `~/.claude-accounts/vault`). A swap writes both parts of the incoming account to the default login, returns the outgoing account's newest token to the vault, verifies, and records everything in a journal; any failure restores the previous state. The layers and state files are described in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Security

- No token, password or full email address goes to a log, journal, event or screen. On macOS the vault lives in the Keychain; Keychain writes use `/usr/bin/security -i` with the command on stdin. On Linux and WSL2 the vault and backups are `0600` files in `~/.claude-accounts/vault`, **not encrypted at rest**: anything that runs as your user, or reads your disk, can read them, which is the protection Claude Code gives its own login there.
- A swap writes a journal before each step, backs up what was in the default login and restores it if anything fails. `cca swap --undo --live` goes back to the previous account.
- `cca status`, `cca choose`, `cca swap --dry-run`, `cca auto` without `--apply`, `cca auto simulate` and `cca policy check` never write to your Claude Code login or the vault. (`cca auto simulate` writes nothing at all.)
- Importing a credential from another live folder is refused by default: it would leave the same refresh token alive in two places and the first renewal would break the other. `cca vault login` makes an independent login instead.
- Real swaps need `--live`, an interactive terminal and the confirmation word. The only exception is unattended swapping, which is on by default and that you can turn off with `cca auto disable`. A guard pause beats it.
- The optional local router listens on loopback only, forwards to a fixed Anthropic address, refuses requests with an `Origin` header or a foreign `Host`, and never stores or logs a credential.

The threat model and every invariant are in [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Troubleshooting

Full guide: [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md). The most common cases:

1. **Swap refused: "recent write to the slot".** A Claude Code process renewed its token seconds ago. Wait a few seconds and run again (auto-swap retries on its own, and keeps retrying an urgent swap for up to 5 minutes).
2. **Auto-swap does nothing and says it is paused by the guard.** A new Claude Code version failed the checks. Run `cca guard status`, read the reason, then see the guide before `cca guard resume`.
3. **"The account is not in the vault".** Store it first with `cca vault import <id> --from slot --live` (if it is the logged-in account) or `cca vault login <id> --live`.
4. **The schedule does not run.** Run `pnpm build` (the job uses `dist/`), then `cca auto install-schedule` again and check `~/.claude-accounts/auto.log`.
5. **An account shows no usage.** Run `cca status --live`; an account that exists only in the vault needs a measurement folder (Quick start, step 4).
6. **New Claude Code sessions cannot connect and the router is installed.** Run `cca router status`; start it with `cca router start`, or leave with `cca router uninstall`.

## For AI agents

Give your agent this prompt to install everything (it follows the steps below and stops to ask you where a step says so):

> Install the Claude Code Account Switcher from https://github.com/alexandrehpiva/claude-code-account-switcher: check my platform (macOS or WSL2), run its `scripts/install.sh`, install the `claude-accounts` skill, register `cca mcp`, then read the skill's `references/install.md` and walk me through registering my accounts (I log in in the browser; never ask me for a password or token), the folder policy, auto-swap and the guard. Check `cca update check` first. Do not swap a real account without me.

Follow these steps in order. Stop and ask the human whenever a step says so.

1. Check the platform (macOS or WSL2 only; see `skills/claude-accounts/references/platform.md`) and the cheap update check if `cca` already exists: `cca update check`.

2. Install the CLI and the skill (the installer links the skill into `~/.claude/skills`, so it stays current with the checkout):

   ```sh
   curl -fsSL https://raw.githubusercontent.com/alexandrehpiva/claude-code-account-switcher/main/scripts/install.sh | sh
   cca --help
   ```

3. Register the MCP server so agents can swap in an emergency:

   ```sh
   claude mcp add cca -s user -- cca mcp
   ```

4. Register the accounts. The login happens in the human's browser: run the command, tell the human which account to sign in with, and wait. The human types the confirmation word where the prompt asks for it. Use ids the human chooses.

   ```sh
   cca vault import <id-of-logged-in-account> --from slot --live
   cca vault login <id> --live            # once per additional account
   cca accounts set-class <id> work       # or: personal
   cca policy init
   ```

   These commands refuse to run without an interactive terminal; ask the human to run them in theirs if needed.
   For auto-swap, each parked account also needs a measurement folder (Quick start, step 4): run `CLAUDE_CONFIG_DIR=<folder> claude auth login` for the human to sign in, then `cca discover --folder <folder> --save`.

5. Rehearse, never swap alone:

   ```sh
   cca swap <id> --dry-run
   ```

6. Automatic swap is on by default, so schedule it (tell the human that it is on, that `burnExpiring` is on by default, and how to turn them off: `cca auto disable`, `cca auto config --no-burn-expiring`). Run `cca auto enable --authorized-by "<who asked, where>"` only to record who asked or to set parameters:

   ```sh
   cca auto install-schedule
   cca guard install-schedule
   ```

7. Verify:

   ```sh
   cca status
   cca auto config
   cca guard status
   pnpm check          # inside the repository: lint, typecheck, tests
   ```

If something breaks on this machine and the cause is in the tool, fork the repository, install from the fork, fix it with tests and offer a pull request to `develop` only with the human's yes (`skills/claude-accounts/references/contribute-fix.md`).

**NEVER do:**

- Put a secret (token, password, refresh token, credential JSON, full email) in chat, logs, notes, commits or arguments.
- Run a real swap (`cca swap`, `cca auto --apply`) without the human present, and never add `--live` yourself to get past a refusal.
- Edit the Keychain items (macOS), the vault or `.credentials.json` files (Linux) or `~/.claude.json` by hand, or with `security` directly.
- Copy credential files or Keychain items between accounts (it leaves one token alive in two places). Use `cca vault login`.
- Run `--live` commands from tests, scripts or scheduled jobs you create. Tests use a temporary `CCA_HOME` and `CCA_KEYCHAIN_BACKEND=file`.
- Run `cca guard resume` to silence a pause before you understand what changed.
- Push, publish or open pull requests unless the human asks.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and the engineering rules in [docs/SPEC.md](docs/SPEC.md). Commits follow [Conventional Commits](https://www.conventionalcommits.org). Run `pnpm check` before you open a pull request. `pnpm smoke` builds, packs and installs the package in a temporary folder and exercises the installed `cca` in full isolation (temporary home, file keychain, no real accounts). Please follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[MIT](LICENSE)
