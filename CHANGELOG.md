# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `cca limit-hit [--json] [--session <id>]`: for a client that got a limit error (for example an assistant running `claude -p`). Same cycle as `cca auto --apply --unattended --limit-hit`, a new `client` origin, and a stable one-line answer (`action`, `swapped`, `from`, `to`, `activeAccountId`, `firstReturnAt`) with exit codes 0, 1 and 2. `cca status --json` gains `slot.changedAt`.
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
