# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.8.1] - 2026-12-15

### Added

- `usage.effectiveSlack` in every account of `cca status --json`: `percent`, `points` and `bottleneck`, the effective headroom the automatic swap ranks by (how much the account can still spend before any window stops it), computed with the `auto.json` settings and each account's learned week cost; `null` for an account without a measurement. Fields that were there are unchanged. `cca capabilities` lists the feature `effective-slack-status`. See `docs/APP-PROTOCOL.md`, "Effective headroom in status".

## [0.8.0] - 2026-12-15

### Changed

- Automatic swap is on by default. With no `auto.json`, `cca` swaps accounts by itself when the one in use nears its limit, as if the file said `enabled` and `unattended` with `authorizedBy` `default`; nothing is written for it. The schedule (`cca auto install-schedule`) or the Claude Code limit hook still has to run `cca`; neither is installed for you. An `auto.json` that exists always wins: a file that is off, including one that never held an authorization, stays off, and a file that is on is not rewritten. A guard pause still beats it. Turn it off with `cca auto disable`. See `docs/adr/0003-auto-swap-on-by-default.md`.
- `cca auto disable` with no `auto.json` now writes one with swapping off (it used to print "already off" and write nothing), and `--json` answers `changed` `true`. `cca settings schema` lists `autoSwap` with the default `true`. `cca auto install-schedule` warns only when the file says swapping is off.

### Added

- The notice `auto-default-on` in `cca auto status` and `cca auto config` (`--json` and a `Warning:` line) while there is no `auto.json`, and one notification on the first monitor run that acts on the default (marker `auto-default-on` in `auto-modes.json`, event `config.default-on`). `cca auto config` shows `Authorized by: default` with how to turn it off.
- The feature `auto-default-on` in `cca capabilities`. See `docs/APP-PROTOCOL.md`, "Automatic swap on by default".
- `notify.command` is now a setting an app can read and change: `cca settings get notify.command` and `cca settings set notify.command '["/path/to/script"]' --events jsonl`. It is a list (the program, then up to 15 arguments of at most 500 characters), checked before anything is written: an absolute path must be an executable file, a bare name must be found on the `PATH`. Because the program runs by itself on every notice, setting it needs the owner's confirmation in the app (action `notify-command`, with the exact program and arguments in the summary); clearing it (`null` or `[]`) does not. In a terminal it is refused as `not-confirmed`, like `autoSwap`: edit the `notify` block of `auto.json`. The chain and its defaults are unchanged, and an `auto.json` with only a `command` is still valid.
- `cca notify test --json` now reports `delivered` and a stable `errorCode` (`command-failed`, `not-delivered`), and keeps standard output to one JSON object. `cca capabilities` lists a new feature, `notify-config`, for the setting and the two notify commands an app reads (`notify status --json`, `notify test --json`). A README section shows how to send notices to a webhook through a small script.

## [0.7.0] - 2026-12-15

This release explains what the automatic swap does, makes the use of an expiring week a switch with a window you can set, adds priority by time and a few modes, and lets you keep an account out of automatic choices. A run with none of the new settings decides as before, with one change: the default week window is now 15 hours (see Changed).

### Added

- `cca auto decisions [--limit <n>] [--json]`: the latest decisions of the automatic swap, newest first, each with a stable `reason` code, the accounts that were not chosen and why (`rejected`) and whether it was applied. `cca auto status --json` gains `mode` (`default`, `balance`, `notify-only` or `priority`), `lastDecision`, `weekExpiry` (the switch and the two windows as they are read) and `priority`, plus `notices` (`week-window-migrated`, `week-window-invalid`). `swap-log --json` entries carry `reasonCode`, the decision behind an automatic swap. `cca auto simulate --with key=value` (repeatable) runs the simulation as if those settings were saved, checked like `settings set`, and saves nothing; the answer lists them as `with`.
- The week that is about to expire is a switch: `weekExpiryEnabled` (on by default). Off, there is no burn of the active account and no harvest of another one, in every mode. `cca settings set weekExpiryEnabled false`.
- `cca priority start <id> --for <hh:mm> [--stop-at <percent>]`, `priority stop`, `priority extend --by <hh:mm>` and `priority status [--json]`: one account kept in the slot for 15 minutes to 72 hours, over the normal rule. It needs unattended swapping to be on. If its 5 hour window fills, the normal rule uses another account and the priority comes back when the window reopens; it ends at the deadline, when the week reaches 99%, when the login stops working, when the account is removed, or when you swap by hand (the confirmation of that swap says so). In the app mode `priority start` asks for confirmation (`priority-start`). New events `priority.started`, `priority.phase` and `priority.ended`, new decision codes `priority-hold`, `priority-enter`, `priority-return`, `priority-ended` and `priority-blocked-by-folder`, and five scenarios for `cca auto simulate --scenario`: `priority-hold`, `priority-relay`, `priority-return`, `priority-week-exhausted` and `priority-expired`.
- Modes and variants, as settings in a file of their own, `auto-modes.json`: `autoMode` (`default` or `balance`; `CCA_AUTO_MODE=balance` still wins for the process), `notifyOnly` (decide and tell what it would swap, without swapping), `respectManualMinutes` (after a swap you made by hand, do not undo it for that many minutes unless the account blocks; reason `manual-swap-respected`; off by default) and the balance parameters `balance.spreadPoints` (25), `balance.floorPercent` (15) and `balance.weekWeight` (1.5). `minRunwayMinutes` is now listed by `cca settings`.
- `cca account set-auto-swap <id> on|off`: keeps an account from ever being chosen as an automatic destination (`excluded-by-owner` in `rejected`). It stays usable by hand and by a priority, and `cca status --json` shows `excludedFromAuto` on each account.
- `cca capabilities` lists four new features: `auto-explain`, `week-expiry`, `auto-modes` and `priority`. The app mode (`--events jsonl`) now also exists on `account set-auto-swap` and `priority start|stop|extend`. See `docs/APP-PROTOCOL.md` for every shape and code.
- `docs/adr/0002-priority-and-modes.md` records the decisions, and `docs/SMART-SWAP.md` has new sections 12 to 17 (the week switch and windows, modes, priority, which rule wins, files, settings and environment).
- Balance mode, opt-in with `CCA_AUTO_MODE=balance` or `cca settings set autoMode balance` (unset, empty or any other value of the variable leaves the file to decide, and the file defaults to the standard decision, which is unchanged): the slot moves to the lightest account when the active one is clearly heavier, so the accounts stay at a similar load with room in both windows. It runs the standard decision first for every hard limit, leaves the burn and the harvest of an expiring week alone, and only chooses the destination of a forced exit and the moves that nothing else forces. New reason `balance-spread`. The variable is forwarded to scheduled jobs when set at install time. See `docs/SMART-SWAP.md`, section 11.
- `tools/sim`, a deterministic simulator for the swap decision (`pnpm sim`): fictitious accounts, generated load profiles, delayed and failed readings, expiring logins, the real decision functions, metrics per run and a parallel sweep runner (worker processes, retry of a failed job, CSV, JSON lines and a Markdown report). See `tools/sim/README.md` and `tools/sim/CALIBRATION.md` (synthetic data, not a measurement of real accounts).

### Changed

- The week windows `harvestWeekHours` and `nearResetWeekHours` now default to 15 hours (they were 12) and move in steps of 5: multiples of 5, from 5, with no maximum. `0`, a value below 5 and a value that is not a multiple of 5 are refused by `cca settings set`, `cca auto enable` and `cca auto config`. If you changed nothing: the first run of the monitor moves a window saved as exactly 12 to 15, field by field, once, and says so (event `config.migrated`, notice `week-window-migrated`, and a notification). A window saved as any other allowed value is kept. A value in `auto.json` that is no longer allowed does not stop the monitor: it is read as 15, the file is not changed, and `cca auto config` and `cca auto status` warn (`week-window-invalid`). A `harvestWeekHours` of 0, which used to mean "never", is read as the switch off. In practice, an account whose week renews within 15 hours (not 12) is now spent to its limit or harvested first, so there can be more going back and forth between accounts and more cases of an account taken to its block. To keep a smaller window, set 10 or 5.
- `burnExpiring` off still turns off only the burn; the harvest of another account's leftover is now turned off by the switch `weekExpiryEnabled`.
- A swap you make by hand (`cca swap`, `swap --undo`, the app) to another account ends a running priority.

## [0.6.0] - 2026-12-14

### Added

- `cca --version` and `-V` print the version and exit 0.
- App protocol for graphical apps (`docs/APP-PROTOCOL.md`): `cca capabilities [--json]` (version, protocol, features); `--json` on `cca swap [--undo] [--dry-run]` (outcome, from, to, journalId, messages); the app mode `--events jsonl` with a structured, single-use confirmation (`confirm-required` with a nonce and a `method`, answered on standard input) on `swap`, `account add|rename|set-class|remove`, `settings set`, `auto enable|disable` and `policy set`; `cca account add <id> --class <c> --label <n> --events jsonl [--replace]` (both browser sign-ins, with `started`, `browser-url`, `code-required`, `measurement-login`, `stored` and `failed` events, never a password), `account rename`, `set-class` and `remove` (only what `cca` owns); `cca settings get|set|schema`; `cca policy set`; and `--json` on `auto|guard install-schedule|uninstall-schedule` and `router install|uninstall`. The terminal lock is unchanged, the app mode is not the default of any command and is never used by hooks, schedulers, the router or `cca mcp`. Changes made in the app mode are recorded in `events.jsonl` as `app.action` and swaps are journaled with origin `app`. The confirmation model and its limits are in `docs/adr/0001-app-mode-confirmation.md`. The live behaviour of `claude auth login` without a terminal is not verified; the login runs behind a port and is tested with a simulation.
- Stable error codes (`docs/APP-PROTOCOL.md`) for every failure of a command with `--json` or `--events`.
- `cca usage tokens [--from <day>] [--to <day>] [--timezone <zone>] [--no-scan] [--json]`: tokens per day, model, speed, region and account, counted from the local Claude Code session records (input, output, cache write in 5 minute and 1 hour classes, cache read, web searches). It reads only metadata and counters, streams large files, keeps an incremental cache (`usage-tokens.json`) so repeat runs read only what was appended and the totals of deleted history remain, and counts each response once across files. The account of each response is `recorded` (measured: the session wrote the account hash, or the file is in the account's folder), `timeline` (estimated from the swap journal) or `unknown`, with the share of each in the `--json` output.

### Changed

- Two terminal commands are stricter, and end with exit code 2 where they used to go on: `cca swap --recent-window-ms <ms>` accepts only a whole number of milliseconds, zero or more (a value that was not a number used to switch the recent-write check off), and `cca swap --undo --dry-run` is refused (it used to undo for real).
- A failure of a command run with `--json` is now the error envelope `{"version":1,"error":{"code","message"}}` on stdout (it used to be a plain message on stderr). The exit code is unchanged for the commands that already set one; output without `--json` is unchanged.
- Origin `app` joins the origins of the swap journal and of `events.jsonl`, and `app.action` joins the event types. A swap journal that has an `app` entry may not be readable by an older `cca`: do not go back to an older version after using the app mode, or clear the journal entries first.
- `cca swap --undo --dry-run` is refused (it used to undo for real), `--recent-window-ms` must be a whole number of milliseconds (zero or more; the app mode cannot go below the default window), `--email` must look like an address, `auto.json` is written under a file lock, and `cca` with no subcommand (or a command group such as `cca account`) still ends with exit code 1 after showing its help.
- Free text of `wake.prompt` is never written to `events.jsonl`: the audit records only its length and a short hash.

## [0.5.0] - 2026-12-14

This release makes `cca` usable by someone else on their own computer, without the WhatsApp assistant: it installs with one command on macOS and WSL2, tells you about swaps with desktop notifications, checks for its own updates and ships a skill that teaches an agent to operate and fix it.

### Added

- `burnExpiring` (on by default): an account whose week resets within `harvestWeekHours` is used up to its limit, ignoring the threshold, the near-reset ceiling and the minimum interval; when its 5 hour window blocks, another account takes over, and it comes back when the window reopens, until the week resets. Never asks anyone. Turn it off with `cca auto enable --no-burn-expiring`, `cca auto config --no-burn-expiring`, `CCA_AUTO_BURN_EXPIRING=0` or the new `cca_setting` MCP tool (read or change this one setting; journaled as `config.change`). New scenario `cca auto simulate --scenario burn-expiring`. With it off, decisions are unchanged.
- `cca update check [--json] [--force]`, `cca update apply [--dry-run]` and `cca update config`: a cached (24 h by default), silent-when-offline check for a newer release tag in the repository (the checkout's `origin`, so a fork follows itself; configurable), and an explicit, reversible update of a clean checkout. Nothing updates by itself and nothing is sent anywhere.
- `scripts/install.sh`: one-command installer (clone, build, link `cca` and the skill) for macOS and WSL2.
- Linux and WSL2 support, chosen by platform with no configuration. The default login is `~/.claude/.credentials.json`; the vault and backups are `0600` files in `~/.claude-accounts/vault` (no encryption at rest, see the security model). Auto-swap, the guard and the router are scheduled as systemd user units behind the same commands, with a message that says how to enable systemd when it is off. The guard skips the Keychain checks and says so, looks in `~/.vscode-server/extensions`, and checks the `.credentials.json` mark. Open sessions are read from `/proc`. `cca vscode-setting` uses the Linux terminal key. The limit hook is now POSIX `sh` and no longer needs zsh. macOS behaviour is unchanged. See `docs/WSL.md`.
- Desktop notifications from the daemon itself, so `cca` is self-sufficient without the WhatsApp assistant: macOS through `osascript` (`display notification`), WSL through `powershell.exe` (a Windows toast, with a tray balloon if the toast cannot be shown) and Linux through `notify-send`. The channel order is now `notify.command`, then the WhatsApp assistant when it is installed and connected, then the desktop notification, then the terminal/log fallback; nothing changes while `wa` works. Programs are found, not guessed; messages travel as data (AppleScript `argv`, base64 JSON on standard input for PowerShell, an argument after `--` for `notify-send`), with no shell, a hard timeout and a fixed error text. Alarms (a failing measurement, a stopped monitor, an account returning) also fall back to the desktop when the assistant is missing, instead of being retried forever.
- `notify` block of `auto.json`: `channel` (`auto`, `whatsapp`, `os`, `none`), `kinds` (`swap`, `refusal`, `guardPause`, `alarm`, each can be turned off) and `dialogTimeoutSeconds`. `notify.command` keeps working unchanged.
- `cca notify status` (which channel the next message would take and why the others are not used), `cca notify test` (one harmless test message; `--ask` also a Yes/No dialog) and `cca notify ask "<question>" --button A --button B` (a dialog with one to three buttons: macOS `display dialog` with `giving up after`, a Windows Forms dialog through WSL, `zenity` or `kdialog` on Linux; a timeout, a closed window or no graphical session is "no answer" and the process is killed at a hard limit).
- MCP tool `cca_ask_owner` (offered when the machine has a desktop channel): an agent asks the owner a one-to-three-button question in a desktop dialog and gets the button pressed, or "no answer". One dialog at a time, five in ten minutes. `CCA_NOTIFY_OS=off` switches the desktop channel off for a process.
- The router is now an interceptor. A plan-limit 429 no longer reaches the agents while another account has room: the first one puts the account on hold until its window resets (in the same `observedRejections` registry auto-swap uses), a single swap runs for everyone (`cca auto --unattended --apply --limit-hit`, journaled as always), requests that would have used the held account wait in the router, and when the slot has moved they are released in order, `releaseSpacingMs` apart, and repeated with the credential now in the slot. In-flight requests that come back with a plan limit join the same swap. A request never waits more than `maxWaitSeconds` (default 90): after it, or when no account has room or the swap fails, the original 429 is handed back untouched and the owner is told once on WhatsApp. Sessions of another account (their own `CLAUDE_CONFIG_DIR`) are never moved onto the slot's account. Streams in progress are never cut.
- Preventive swap: every answered request writes the `anthropic-ratelimit-unified-*` utilization to `meter-input/<account>.txt` (the file the meter already reads; the meter now ignores a capture older than 10 minutes), and a swap is asked for when the worse window reaches `preventivePercent` (default 99).
- `router.json` gets an `interceptor` block (`enabled`, `maxWaitSeconds`, `releaseSpacingMs`, `preventivePercent`, `maxQueued`). Held request bodies are limited in memory (24 MiB each, 256 MiB together); beyond the limits, or if the gate itself fails, the request is forwarded straight (fail-open).
- Watchdog from outside the monitor: the `guard` job now runs every 5 minutes and reads the heartbeat of the `auto` job. A stopped job, a hung one (live process, no tick) or one that ticks but does not measure is restarted with `launchctl kickstart -k` (up to 3 times per incident) and the assistant is told once per incident (once more if the restarts did not cure it). `cca guard watchdog` runs one pass by hand.
- The `auto` job checks the guard heartbeat in turn (restarts the guard and tells once if it stays silent), `cca guard status` warns about a silent guard and `cca_status` (MCP) returns a `health` block for both jobs.

### Fixed

- The frontmatter of the `claude-accounts` skill is valid YAML again: the description lines were not indented, so Claude Code listed the skill without its description.
- `CCA_AUTO_BURN_EXPIRING` and `CCA_NOTIFY_OS`, when set at install time, reach every scheduled job (launchd and systemd), and the router applies `CCA_AUTO_BURN_EXPIRING` to its headroom verdict.
- The over-threshold alarm no longer fires when the tool kept the active account on purpose (stay near a reset, a reservation, the minimum interval, no lighter account); it still fires when the swap failed to move it.
- An independent login (`cca vault login <id> --replace`) done while the account was still live in the slot is no longer overwritten by the older, shared slot token when the account leaves the slot, and `cca status` no longer calls it an obsolete copy.
- A usage limit that Claude Code already refused (a 429 or a `rate_limit_event` with status `rejected`, or a window measured at 100%) stays on that account until the window resets. A later `/usage` that still shows headroom no longer heals the vault copy and swaps the slot back onto the account that just ran out.

## [0.4.0] - 2026-12-11

This release answers the request that the monitor never again leaves an account to run out while another one has room: it leaves earlier, looks faster the closer it gets, tells an agent exactly what broke when it cannot measure, and refuses an account whose folder was logged in as someone else.

### Changed

- The default swap threshold is 85% (it was 90%), for the 5 h window and the week. `auto.json` keeps whatever it already says.
- The default `checkMinSeconds` is 10 and `minMeasureSeconds` is 5. The interval now counts from the start of a measurement.
- An account that cannot be measured is retried once a minute instead of twice the minimum.
- `cca status --live` measures for real (it ignored a cache younger than 5 minutes before).

### Added

- Adaptive pace of the active account: 5 minutes below 60%, 2 minutes from 60 to 75%, then 60 seconds shrinking to the minimum at the exit, and never so long that six readings do not fit before the exit at the current rate. A scheduled run stays in the process and measures again by itself while the wait is 45 seconds or less (a burst of up to 10 minutes), under a measurement lock so two measurements never overlap.
- Projection to the threshold: a window that would reach the exit before the next reading is in hand makes the account leave now (`exit-projected`).
- Only the active account is measured every run; the others every `inactiveMeasureSeconds` (240) and from the cache in between. New `measureLatencySeconds` (30).
- Alarm for a failing measurement: after `unmeasuredSwapRounds` runs (3) one alarm wakes the session with the exact error (kind of process failure, or the shape of an unrecognized `/usage` output), what may have changed and what to do; it is not repeated while the error is the same, and one message goes out when the measurement works again. With it the slot already moves to the account with the most real headroom, or, when none qualifies, the alarm lists every account with the reason and the time the first one returns.
- Identity guard: a registered folder logged in as a different account, or as another registered account, is not eligible, is not measured and is not counted as headroom; `cca status` and `cca_status` say why, the owner is told once, and it is accepted again on its own when the folder holds the right login. The usage cache drops a sample taken under another identity.
- Minimum gain (`minDestinationGainPercent`, 5) for a destination above the threshold, so two accounts between 85 and 96% do not trade places; the last headroom (`emergencySlackPercent`, 1) is accepted when the active account is blocked, at 99% or about to overflow.
- Effective slack across the two windows (`weekPerFiveHourPoint`, `fiveHourRenewalMinutes`): the points of 5 h an account can still spend before any limit, weighing the week against the window and the window's coming reset. See the README.
- When every account is spent, the slot moves to the one that returns first (`moveToFirstReturn`), one notice names the time, and when one returns a single alarm lists the sessions that stopped (id, folder, time, last action, resume command) without waking any. Transcripts with a limit record trigger an immediate fresh measurement.
- Stale vault copies: when the active account is within 15 points of the threshold (or cannot be measured) and a parked account has a stale vault copy but its own folder is logged in as the same account, measured in both windows with headroom, the copy is refreshed from the folder before deciding (`vault-copy-healed` event) instead of dropping the account. If that is not possible, the over-threshold alarm now names the free account, why it was left out and the command to fix it, once.
- A reserved active account at the ceiling leaves; an old reading no longer stands in for an account that could not be measured now; the first tick after a silent gap raises an alarm.

## [0.3.0] - 2026-12-11

This release answers an incident in which the active account hit its limit while the automatic swap kept saying "not measured": `claude -p /usage` had started to print elapsed-time segments, which the parser could not read.

### Fixed

- `/usage` parser: the lines now carry elapsed-time segments (`23% used · 19m of 5h · resets ...`, `... · day 3 of 7 · resets ...`), which made the whole line unreadable, so the account counted as "not measured" or lost its weekly figure. The `Session (5hr)`, `Weekly (7 day)` and `Weekly <model>` headings are read too.
- An account whose week (or 5 h) was not measured no longer counts as free: headroom is the larger of both windows, and the auto-swap and `cca choose` do not pick it.
- `cca swap --wait` now also retries a swap refused only because open sessions wrote the slot a moment ago.

### Added

- `cca mcp`: MCP server (`cca_status`, `cca_recommend`, `cca_swap`, `cca_undo`) so agents swap without the typed confirmation; the checks live in the tools, who asked goes to the journal (`requestedBy`, origin `agent`) and the owner is told on every swap.
- Auto-swap leaves an active account that cannot be measured for `unmeasuredSwapRounds` runs (default 3) when another account is measured in both windows with headroom, and raises an alarm (`wa notify`, optional `alarmSessionId` to wake a session) when measuring keeps failing or the active account is past the threshold without a swap.

## [0.2.0] - 2026-12-09

This release answers an incident in which every account ran out of window in turn, the monitor looked at the clock only every five minutes while it waited, the open sessions that had stopped were never told about the new account, and nobody could say who had triggered a swap.

### Added

- `cca limit-hit [--json] [--session <id>]`: for a client that got a limit error (for example an assistant running `claude -p`). Same cycle as `cca auto --apply --unattended --limit-hit`, a new `client` origin, and a stable one-line answer (`action`, `swapped`, `from`, `to`, `activeAccountId`, `firstReturnAt`) with exit codes 0, 1 and 2. `cca status --json` gains `slot.changedAt`.
- While every account is blocked, the next check now lands just after the first account returns (its return time plus 5 seconds, kept within `checkMinSeconds` and `checkMaxSeconds`) instead of a fixed 300 seconds. A return further away is approached in steps of `checkMaxSeconds`, so the monitor never goes quiet and swaps on the first check after the restore.
- A heartbeat for the schedule: every scheduled tick writes `lastTickAt`; a silence longer than the larger of 10 minutes and 3 times `checkMaxSeconds` produces an `auto.gap` event and a `gap:` line in `auto.log`. New `cca auto status` shows the last tick, the next check and the last measurement, and warns when the monitor is silent.
- Decisions carry `rejected` (`accountId` and a stable `reason` such as `blocked-until <ISO>`, `not-measured`, `vault-obsolete`, `five-hour-window-above-threshold`, `projected-short-runway`), stored in the `auto.decision` event; the wait and no-lighter messages say why each account was passed over.
- Runway under an unknown load: when the active account shows no rising load (stopped at the ceiling, blocked or idle), a destination is judged by its own burn profile, then the active account's profile, then a conservative floor (`unknownLoadPercentPerMinute`, default 1 point per minute, 0 turns it off) that applies while sessions are open. Messages and `cca auto simulate` name the source of the estimate instead of promising hours. `cca auto enable --unknown-load-pp-min`.
- Every `auto.decision`, `auto.swap` and `auto.notify` event, every swap journal and every `auto.log` line records its `origin` (`scheduled`, `limit-hook`, `manual-auto`, `manual-swap`, `client`, `external`); `cca swap-log` shows it.
- Waking stopped sessions: the `StopFailure` hook now records which sessions stopped (id, folder, the claude pid, the active account; never conversation content) through `cca wake record`. New `cca wake list | run | clear` and a `wake` block in `auto.json` (`mode` off, notify or resume, `prompt`, `maxSessions`) notify, or for sessions whose process is gone resume with `claude --resume`, after a committed swap or when the active account has headroom again. Sessions still open are only notified, because a second process on the same conversation would corrupt it. Each run writes a `wake.run` event; a failed wake never undoes a swap.
- New simulate scenarios `incident-all-blocked-then-restore`, `candidate-ignored-before-block` and `pro-burst-after-swap`; scheduled timelines follow the check interval on launchd ticks.
- Optional local router (`cca router install | status | start | stop | uninstall | serve`): an always-on loopback forwarder to Anthropic that passes requests and streamed responses through untouched, attributes a plan-limit `429` to the account that sent the request and records the decision in `router.log`, with install and uninstall of `ANTHROPIC_BASE_URL` in `settings.json` and a launchd agent. The guard reports its health without ever pausing swapping.

- Smart swap exit plan: a usage projection (short, long and burst rates times a safety factor), an absolute ceiling (97%) and a near-reset rule, so an account leaves before it hits its limit instead of after.
- Capacity-aware destinations: each candidate gets a runway (minutes until it would fill under the current load, using a window-size ratio from `capacityWeights`, learned burn profiles or the plan label), and a destination that would run out within minutes is passed over. When none lasts, the swap goes to the longest runway and the next check is soon.
- Adaptive check interval (30 to 300 seconds) driven by how close and how fast the active account is rising, with a limit-triggered early check.
- Persistent swap delivery: an urgent swap (blocked, at the ceiling, projected, at the threshold) retries with backoff for up to 5 minutes, uses a 2 second recent-write window and queues for the swap lock, instead of giving up after four refused attempts. Slow or failed deliveries are reported once.
- Single-flight delivery: a run lock (`auto-run.lock`) lets only one process deliver a swap at a time, so many simultaneous runs and limit hooks produce exactly one swap.
- `cca auto simulate` with synthetic scenarios (`parallel-agents`, `near-ceiling`, `blocked`, `incident-90-to-100`, `pro-exhausting`, `rising-43`), `cca swap --wait <seconds>`, `cca auto --scheduled` and `--limit-hit`, and the matching `cca auto enable` options.
- `pnpm smoke`: builds, packs and installs the package in a temporary prefix and exercises the installed `cca` in full isolation (file keychain, temporary home), including a swap under constant rewrites of the default login and ten simultaneous runs.
- `cca auto --apply` queues briefly behind another swap instead of refusing at once.

### Fixed

- A parked account with no fresh reading (the usage command cannot reach it and its cache entry expired) is judged by its latest history reading, up to 6 hours old, instead of being ignored as "not measured": an account whose window has reset becomes a candidate on the first check after the reset, and a candidate with plenty of headroom is no longer skipped because its cache entry expired.
- A swap no longer loops until the account reaches 100% when many Claude Code processes keep rewriting the default login: the previous 10 second recent-write refusal with four attempts could be refused every time.
- `cca auto config` no longer claims the WhatsApp assistant was detected when it is not installed.

## [0.1.0]

Initial public release.

### Added

- Account registry: register, list, inspect and discover Claude Code accounts, each with its own configuration directory.
- Usage meter: measures the 5 h window and the weekly window per account.
- Launcher: starts Claude Code under a chosen account, with a working folder per account.
- Hot swap through the vault: switches the default credential slot between accounts using the macOS Keychain, with a journal and undo.
- Auto-swap: unattended swaps driven by a schedule or by a Claude Code limit hook, with thresholds and reservations.
- Smart swap algorithm: picks the account with the best headroom by comparing the measured windows.
- Version guard: checks new Claude Code versions before you rely on them.
- Notifications through the WhatsApp Agent Assistant when it is installed; everything works without it.
