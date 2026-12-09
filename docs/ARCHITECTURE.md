# Architecture

`cca` is a single Node.js (>= 24) TypeScript program. The command line in `src/cli` wires together a set of small modules, one directory each under `src/`. Business rules (which account to use, when to swap) are pure functions; everything that touches the outside world (Keychain, processes, files, launchd) sits behind a port or a thin adapter so it can be replaced in tests.

## Overview

```
 cli                                      commands, composition of real adapters
  |
 guard      auto      integration         workflows: version watcher, unattended runs, account model
  |          |           |
 router                                   optional loopback forwarder to Anthropic, plan-limit attribution
  |
 notify                                   notification channels (WhatsApp, custom command, fallback)
  |
 swap     launcher     policy             engines: hot swap, run in an account, folder policy
  |                      |
 keychain               meter             Keychain port and backends, usage measurement
                         |
                      registry            account registry, identity, reservations, atomic files
  |
 core                                     shared types, ports, paths (reads the environment)
```

Read it as "may depend on", from top to bottom. `core` depends on nothing. The table below lists the real dependencies, taken from the imports.

## Layers

| Directory         | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Depends on                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/core`        | Shared contracts (`AccountRecord`, `UsageSample`, `Reservation`, `ClockPort`, `KeychainPort`) and `paths.ts`, which resolves the state and home folders from the environment.                                                                                                                                                                                                                                                                                                                                                                                                                                              | nothing                                                                                       |
| `src/keychain`    | The `KeychainPort` and its two backends: `SecurityCliKeychain` (`/usr/bin/security`) and `FileKeychain` (a directory of `0600` files, for tests and labs). Chunking of large secrets.                                                                                                                                                                                                                                                                                                                                                                                                                                      | `core`                                                                                        |
| `src/registry`    | Account registry (`accounts.json`), identity discovery (masked email, 6 hex account hash), duplicate detection, reservations, `status` report, atomic JSON file writes with a file lock, `UserFacingError`.                                                                                                                                                                                                                                                                                                                                                                                                                | `core`; `meter` and `integration` (only `status-report.ts`)                                   |
| `src/meter`       | Usage measurement: sources (Claude Code statusline cache, rate-limit header files, `claude -p /usage`), 5 minute cache, parser, window maths (`effectivePercent`, `blockState`).                                                                                                                                                                                                                                                                                                                                                                                                                                           | `core`, `registry` (atomic file helper)                                                       |
| `src/policy`      | Folder policy (`policy.json`, globs), `choose` (rank accounts for a folder and explain exclusions).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `core`, `meter`, `registry`                                                                   |
| `src/launcher`    | Runs a command in an account: builds the environment (`CLAUDE_CONFIG_DIR`, strips account scoped variables), shell lines, VS Code settings snippet, process runner.                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `core`                                                                                        |
| `src/swap`        | The hot swap engine: vault, vault login, journal, lock, redaction, `~/.claude.json` identity rewrite, restore and undo, swap state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `core`, `keychain` (port), `launcher` (constants)                                             |
| `src/integration` | The account model that glues the pieces: slot roles (active, parked, folder, stale), account source, choice service, event log, the manual `auto` decision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `core`, `registry`, `swap`, `meter`, `policy`, `launcher`, `auto`                             |
| `src/auto`        | Unattended swapping: configuration (`auto.json`), the decision (`unattended-decision.ts`) and its pure helpers: `projection.ts` (usage rates and projection), `capacity.ts` (runway and window-size ratio), `check-interval.ts` (adaptive wait, aligned with the first return while waiting), `heartbeat.ts` (tick stamp, `auto.gap`, `cca auto status`), `timeline.ts` and `scenarios.ts` (synthetic timelines for `cca auto simulate`); the run cycle (`unattended-run.ts`), `swap-delivery.ts` (persistent delivery of a swap) and `run-lock.ts` (single-flight lock), usage history, launchd schedule, command runner. | `core`, `registry`, `meter`, `policy`, `swap`, `integration`, `guard` (pause check), `notify` |
| `src/guard`       | Version watcher: binary discovery, literal mark scanner, lab runner, guard state, pause and resume, self-heal launcher, launchd schedule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `core`, `auto`, `swap`, `registry`, `launcher`, `integration`, `notify`                       |
| `src/router`      | The optional local router: HTTP forwarder to a fixed Anthropic upstream (`router-server.ts`), plan-limit detection from response headers (`plan-limit.ts`), the capacity verdict that re-applies the auto-swap decision read-only (`claude-capacity.ts`), `router.log` and `router-state.json` (`router-events.ts`), the port (`router-config.ts`), install and uninstall of the `env` lines in `settings.json` (`router-settings.ts`, `claude-settings.ts`), the launchd agent (`router-service.ts`), the health probe (`router-probe.ts`) and the guard's informational check (`router-check.ts`).                       | `core`, `registry`, `auto`, `integration`, `meter`, `policy`                                  |
| `src/notify`      | Notifications: the `Notifier` port (reports the channel that handled the message), `WhatsAppNotifier` (`wa`), `CommandNotifier` (custom `notify.command`), `FallbackNotifier` (terminal and log), and `createNotifier`, which picks the channel.                                                                                                                                                                                                                                                                                                                                                                           | nothing (it declares its own small command port)                                              |
| `src/cli`         | Command definitions (commander) and composition: builds real adapters and injects them into the modules above. The only layer that knows every other one.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | all                                                                                           |

### How to read the dependency table

- The intended direction is `cli` on top, then the workflows (`guard`, `auto`, `integration`, `router`) and `notify`, then the engines (`swap`, `launcher`, `policy`, `meter`, `registry`), then `keychain` and `core`.
- Three small exceptions are deliberate and explained in the code: `registry/status-report.ts` formats a report from meter and slot-model data; `auto` calls `guard` to honour a pause; `integration/auto-decision.ts` reuses the `auto` decision functions. They create cycles between directories but not between files, with one exception: `auto/smart-swap.ts` and `auto/unattended-decision.ts` import each other for types and constants only.
- `router` reads the same state that auto-swap reads (`AccountSource`, usage cache, policy, reservations, `auto.json`) and calls `decideUnattended` read-only, so the router's idea of "is there headroom?" is the auto-swap rule itself, not a copy. Nothing in `router` writes that state. The guard only stores the result of the router check in `guard.json` (`guard/guard-state.ts` has the schema; the CLI composes the two).
- Shared helpers that many layers import live in `registry` (`atomic-file.ts`, `user-error.ts`, `schema.ts`) and `meter` (`time.ts`, `usage-math.ts`).

## Ports and adapters

| Port                              | Real adapter                                                                                                                                            | Test adapter                                              |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `KeychainPort`                    | `SecurityCliKeychain`                                                                                                                                   | `FileKeychain`, selected with `CCA_KEYCHAIN_BACKEND=file` |
| `ClockPort`                       | `systemClock`                                                                                                                                           | fixed or advancing clocks                                 |
| `ProcessRunner` (meter, launcher) | real child processes                                                                                                                                    | recorded or scripted runners                              |
| `CommandRunner` (auto, guard)     | `realCommandRunner`                                                                                                                                     | fake runners                                              |
| `Notifier` (notify)               | `WhatsAppNotifier` through the `wa` command, `CommandNotifier` for a custom command, terminal and log fallback (see [INTEGRATIONS.md](INTEGRATIONS.md)) | in-memory notifier, fake executor                         |
| `DetachedLauncher` (guard heal)   | detached `spawn` with a log file                                                                                                                        | fake launcher                                             |
| `ClaudeCapacity` (router)         | `ClaudeCapacityJudge`: reads the `cca` state on disk and re-applies the auto-swap decision                                                              | scripted verdicts                                         |
| `RouterProbe` (router, guard)     | `fetchRouterHealth`: asks the router's health path                                                                                                      | fake probe, or the real router on a free port             |

Environment reads happen only at the CLI composition edge and in `core/paths.ts`. The CLI modules `auto-commands.ts`, `guard-commands.ts`, `swap-commands.ts` and `launcher-commands.ts` default their injected environment to `process.env` (the launcher and login need the user's own environment to hand to the child process), and `guard/keychain-name-probe.ts` takes it as a defaulted parameter; domain code receives values as arguments. Paths and settings come from `core/paths.ts`: `CCA_HOME` (state folder), `CCA_USER_HOME` (the home used to find `~/.claude.json`), `CCA_KEYCHAIN_BACKEND` (`keychain` or `file`), `CCA_LAB_KEYCHAIN_DIR`. One more variable exists for tests and lab runs only: `CCA_ROUTER_UPSTREAM_URL` points `cca router serve` at a local fake Anthropic. It is accepted only as an `http` address on a loopback host, anything else is refused, and the launchd agent never receives it.

## Control flow of a hot swap

```
cca swap <id>
  1. lock         exclusive cca lock (queued with --wait); refuse if the default login was written recently
                  (10 s; 2 s for an urgent unattended swap)
  2. backup       copy the default login item and the oauthAccount block into the Keychain
  3. return       read the live default login, put the outgoing account's newest token in the vault
  4. credential   write the incoming credential to the default login item
  5. identity     replace only the oauthAccount key of ~/.claude.json (temp file + rename, re-read)
  6. verify       credential and identity belong to the same account; the return to the vault matches
  7. commit       update swap-state.json, prune old backups, release the lock
 any failure in 3-6: restore from the backup, journal the reason
```

Every step is written to the journal before it runs. See [SECURITY-MODEL.md](SECURITY-MODEL.md) for the invariants behind each step.

## Control flow of an unattended run

`cca auto --apply --unattended` (launchd or the `StopFailure` hook) does one cycle in `auto/unattended-run.ts`:

1. Sync the vault state with what the default login shows (a swap made outside `cca` is detected by the account hash).
2. Measure the usage of every measurable account (cache of 5 minutes, `--fresh` ignores it).
3. Discover the folders of open `claude` sessions, so the folder policy applies to all of them.
4. `decideUnattended` (pure): keep, swap or wait, with the reason and the ranking. See [SMART-SWAP.md](SMART-SWAP.md).
5. Append the decision to `events.jsonl`. If the guard is paused, stop here.
6. Deliver the swap (`auto/swap-delivery.ts`). It takes the run lock (`auto-run.lock`) so that only one process delivers a swap at a time; a process that loses the lock waits and then reads the state: the swap is already done (`run-lock-superseded`) or it takes over. An urgent swap (blocked, ceiling, projected, threshold) is retried with a short backoff until it commits or `swapPersistMinutes` pass, with a 2 second recent-write window; any other swap keeps the strict 10 second window and 4 attempts, 15 seconds apart. Each attempt is an `auto.swap` event with a stable `reason`.
7. Update `auto-state.json` (last swap, harvest, `nextCheckAt` from `auto/check-interval.ts`, `lastMeasuredAt`) and send a notification, once per situation.

## State on disk

Everything lives under `~/.claude-accounts` (or `CCA_HOME`); the folder is `0700` and the state files `cca` writes are `0600`. None of these files holds a token, a password or a full email address. Credentials live only in the Keychain.

| File or folder                                     | Content                                                                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts.json`                                    | Registry: id, label, class, folder, account hash, organization, masked email                                                                    |
| `policy.json`                                      | Folder policy                                                                                                                                   |
| `reservations.json`                                | Active reservations                                                                                                                             |
| `swap-state.json`                                  | Vault state: active account, parked accounts, last swap                                                                                         |
| `journal/`                                         | One JSON file per swap, undo or restore, with steps and outcome                                                                                 |
| `swap.lock`                                        | Exclusive swap lock                                                                                                                             |
| `auto-run.lock`                                    | Single-flight run lock of the unattended delivery: pid, random token, start time, holder                                                        |
| `auto.json`                                        | Authorization and smart swap parameters                                                                                                         |
| `auto-state.json`                                  | Last swap time, notifications already sent, harvest in progress, refusal count, `nextCheckAt`, `lastMeasuredAt`                                 |
| `usage-history.json`                               | Short measurement history (6 hours, 100 points per account) and the learned burn profile per account, for the projection and the capacity ratio |
| `usage-cache.json`, `usage-probe/`, `meter-input/` | Measurement cache, probe folder, optional rate-limit input files                                                                                |
| `events.jsonl`, `events.jsonl.1`..`.3`             | Append-only events: `auto.decision`, `auto.swap`, `auto.notify`, `guard.*`; rotated at 5 MB, three rotated files kept (see Retention below)     |
| `auto.log`, `guard.log`                            | Output of scheduled runs; `auto.log` is trimmed by the scheduled run (see Retention below)                                                      |
| `guard.json`                                       | Verified Claude Code versions, pause, notifications and self-heals already done, last router check                                              |
| `router.json`                                      | Port of the local router (no secret)                                                                                                            |
| `router.log`                                       | One JSON line per router decision: time, route, reason, path, status. Never headers, bodies or tokens                                           |
| `router-state.json`                                | What `cca router status` shows: pid, port, start time, last decision                                                                            |
| `router-install-state.json`                        | How `settings.json` looked before `cca router install`, so `uninstall` can put it back                                                          |
| `router.launchd.log`                               | Output of the router process under launchd                                                                                                      |
| `guard-heal/`                                      | One log per self-heal attempt                                                                                                                   |
| `login-*`                                          | Temporary folder of a running `cca vault login`; removed when it ends                                                                           |

launchd agents are written to `~/Library/LaunchAgents/com.claude-accounts.auto.plist`, `com.claude-accounts.guard.plist` and, if you install the router, `com.claude-accounts.router.plist`. Vault items are Keychain generic passwords named `claude-accounts.<id>` and backups `claude-accounts.backup.<journal id>`, under the macOS user name.

## Testing

Tests are in `tests/` and use the `vitest` runner. They never touch the real Keychain or the real home: each test creates a temporary `CCA_HOME` and `CCA_USER_HOME` and uses `CCA_KEYCHAIN_BACKEND=file` with fictional accounts. `pnpm check` runs lint (Biome), the type checker and the tests. Engineering rules for contributors are in [SPEC.md](SPEC.md).

The router has its own tests (`tests/router-*.test.ts`) that run the real server against a fake Anthropic on a loopback port, and `pnpm smoke` runs the packaged `cca router serve` the same way. `src/router/lab/probe-headers.ts` is a lab that records what a real `claude` sends to a local base URL (results in `docs/lab/router/RESULTS.md`).

The guard also runs lab scripts compiled from `src/guard/lab/` (shipped in `dist/guard/lab/`, run with plain node; results in `docs/lab/swap/RESULTS.md`): they start a real `claude` binary in a temporary folder against a local server and fictional accounts, to prove that the credential swap is seen by a live process.

## Retention

Nothing under the state directory grows without bound.

| File                   | Rule                                                                                                                                                                                                                                                                                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `events.jsonl`         | Rotated when it passes 5 MB: `events.jsonl` becomes `events.jsonl.1`, `.1` becomes `.2`, and so on; three rotated files are kept and the oldest is deleted. A reader that follows the live file should reopen it when its size shrinks.                                                                                                     |
| `auto.decision` events | A `keep` decision with the same reason as the previous `auto.decision` event, less than 30 minutes before, is not written again (the run still measures, updates its state and writes its line to `auto.log`). Any change of action or reason is written at once, and an unchanged `keep` is written again every 30 minutes as a heartbeat. |
| `auto.log`             | launchd redirects the output of the scheduled run to this file and never rotates it. Each scheduled run trims it: over 2 MB, only the newest 256 KB stay (cut at a line start). `guard.log` is a launchd redirect as well; to bound it, truncate it from time to time (`: > ~/.claude-accounts/guard.log`) or let `newsyslog` rotate it.    |
| `usage-history.json`   | 6 hours and 100 points per account.                                                                                                                                                                                                                                                                                                         |
| `journal/`             | One file per swap. Backups of the credential are pruned by the swap engine; the journal files themselves are kept, since they are the record `cca swap-log` and undo read. Delete old ones by hand if the folder grows (they hold no secret).                                                                                               |
