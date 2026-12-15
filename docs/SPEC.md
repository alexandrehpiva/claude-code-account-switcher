# Engineering rules and module contracts

Rules for anyone changing `cca`, human or automated. They exist because the tool handles credentials and writes to files that Claude Code reads. For the layers see [ARCHITECTURE.md](ARCHITECTURE.md); for the security reasoning see [SECURITY-MODEL.md](SECURITY-MODEL.md).

## Hard rules

1. **No secret in types, logs, registry files, error messages, test output or commits.** Never a token or a full email address. In logs use only the account id and the 6 hex `accountHash`.
2. **No secret in a process argument list.** Writes of `cca`'s own Keychain items go through `/usr/bin/security -i` with the command on stdin. The only argv write is the default login item when it exceeds the `security -i` line limit, the same fallback Claude Code uses.
3. **Never touch real state during development and tests.** Do not read or write the real Keychain (`Claude Code-credentials*`), `~/.claude.json`, `~/.claude`, or `~/.claude-accounts`; do not run `claude` against the default login. Every test uses a temporary `CCA_HOME` and `CCA_USER_HOME` (`mkdtemp`), `CCA_KEYCHAIN_BACKEND=file` and fictional accounts.
4. **A real swap only with the user present.** The command needs `--live` and an interactive confirmation. No test, script or automation runs a `--live` command. The single exception is unattended swapping, which is on by default and which the user can turn off with `cca auto disable` (ADR 0003).
5. **No regular expressions or word lists to interpret natural language.** Parsing structured program output (JSON, headers) is fine. Free text from `/usage` is read by the logic in `src/meter/usage-parser.ts`.
6. **Do not remove features.** Add; if something must go, say so in the pull request and update the documentation.
7. **The guard is not weakened to make a check pass.** Do not loosen a mark or a lab verdict; find out what changed in Claude Code first.

## Conventions

- Code identifiers in English. Text for users, prompts, comments and commit messages in the project language (English). A value that repeats as text becomes an enumerator or a constant.
- TypeScript `strict`, ES modules, imports with the `.js` extension, no `any`, no non-null assertion (Biome enforces it).
- Conventional Commits, for example `feat(registry): add duplicate detection`. Keep them small; explain why in the body.
- `pnpm check` (lint, type check, tests) must pass before every commit.
- Tests follow Given-When-Then, are deterministic, and inject a clock (`ClockPort`) instead of reading time. Process and Keychain access go through ports with fakes.
- Zod validates every file read from disk. State files are written atomically (temporary file plus rename), mode `0600`, in a `0700` folder.
- Interface changes to shared contracts in `src/core/types.ts`: do not rename fields; add an optional field and document it in the commit.

## State, paths and environment

`src/core/paths.ts` resolves every path from `CCA_HOME`, `CCA_USER_HOME`, `CCA_KEYCHAIN_BACKEND` and `CCA_LAB_KEYCHAIN_DIR`. It is the only place that reads `process.env`. State files are listed in [ARCHITECTURE.md](ARCHITECTURE.md).

## Module contracts

**Registry** (`accounts.json`). `discover` scans candidate folders and reads **only** the `oauthAccount` key of `<folder>/.claude.json` (no folder means `<userHome>/.claude.json`). It derives `accountHash`, `orgName`, `orgType`, `emailMasked` and `hasExtraUsage`, and never copies the UUID or the full email. A folder with no `oauthAccount` is "no login" and creates nothing. Accounts with the same `accountHash` are duplicates: `status` groups them and `choose` counts them once.

**Meter.** The `UsageSource` port has three implementations: the Claude Code statusline cache, rate-limit header files, and `claude -p /usage` run with the account's `CLAUDE_CONFIG_DIR` (only when measuring live). Results are `UsageSample`s cached for 5 minutes. A failing source yields a "not measured" sample, never an exception that breaks `status`. Duplicate accounts are measured once; a member with its own folder measures for the group.

**Policy** (`policy.json`). `folderRules` (path glob to allowed classes and ids) and `defaultAllowed`. The default proposal makes folders under a `work/` directory accept only `work` accounts. A glob match is fine; no natural language matching.

**Reservations** (`reservations.json`). `reserve`, `release`, `list`; an expired reservation disappears on its own, using the injected clock.

**Choice** (`choose(folder, urgency)`). Excludes blocked accounts until reset, accounts the policy denies, duplicates of the same real account, and accounts reserved by another holder (for `background` urgency; `interactive` ignores a reservation with a warning). Ranks by headroom, then by nearest reset, and returns the reasons for every exclusion.

**Launcher.** `cca run [--account X | --auto] [--folder P] -- <command...>` exports `CLAUDE_CONFIG_DIR` (it omits the variable for the default login, because an explicit `~/.claude` points to a different Keychain item), removes variables that would override the chosen account (`CLAUDE_CONFIG_DIR`, `CLAUDE_SECURESTORAGE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`), inherits stdio and propagates the exit code. `cca vscode-setting` prints a snippet and writes only with `--write` and confirmation; the VS Code extension follows a change only after the window is reloaded.

**Keychain backends.** The platform picks the real one. `CredentialsFileKeychain` (Linux) keeps the default login in `~/.claude/.credentials.json` and the vault in `0600` files. `SecurityCliKeychain` (macOS) writes by `security -i` on stdin, in chunks, and re-reads to prove a write (the command can exit 0 on a command error). It refuses Claude Code's own `-overflow-a/b` format. `FileKeychain` keeps `0600` files for tests. One contract test runs against both; the real backend runs only with `CCA_RUN_REAL_KEYCHAIN_CONTRACT=1` and a throwaway service name (`cca-contract-test-<random>`), never on `Claude Code-credentials*`.

**Vault.** Items `claude-accounts.<id>` under the macOS user name. Each account is `parked` (live copy in the vault) or `active` (live in the default login; the vault copy is a backup marked obsolete until the next return). Invariant: one live owner per account.

**Swap.** Seven steps, journaled before each one: lock, backup, return of the outgoing account, credential write, identity write (only the `oauthAccount` key, temp file plus rename, re-read), verify, commit. A failure in steps 3 to 6 restores from the backup. It refuses when the default login was written recently (10 seconds, or 2 seconds for an urgent unattended swap, which is also retried persistently for up to 5 minutes) or another swap is running (`--wait <seconds>` queues behind it instead). `--dry-run` prints the plan and touches nothing. Acceptance: 20 swaps A to B to A without losing a credential, an injected failure at every step restores the state, `--undo` works, and no planted secret appears in the journal, backups on disk or output.

**Auto and guard.** Decision functions are pure and take their inputs as arguments. Notifications go through the `Notifier` port and a failure never undoes a swap. The guard pause beats the authorization in `auto.json`. See [SMART-SWAP.md](SMART-SWAP.md) and [SECURITY-MODEL.md](SECURITY-MODEL.md).

**Modes and priority.** `src/auto/modes-store.ts` owns `auto-modes.json` (version 1, strict): the base mode (`default` or `balance`), `notifyOnly`, `respectManualMinutes`, the week switch, the balance parameters, the accounts excluded from automatic swaps and the markers of one-time changes. Reading never throws (a missing or unusable file is the defaults); a write refuses to replace a file it cannot read. `mode-decider.ts` is the one place that turns the saved modes and `CCA_AUTO_MODE` into the decision function, so the hook, the schedule, the router, the simulation and the status cannot disagree. `week-expiry.ts` holds the rules of the two week windows and `migrations.ts` the one-time change from 12 h to 15 h. `priority-decision.ts` is pure: it takes the decision the normal rule reached and the priority in force, and returns what to apply; `priority-store.ts` keeps `priority.json` and `priority-last-end.json`; `priority-run.ts` applies it inside the unattended run. The new settings do not go into `auto.json`, which is strict: an older `cca` would reject a field it does not know. The default decision is computed first and untouched, so a run with no priority and no new setting decides exactly as before. See [SMART-SWAP.md](SMART-SWAP.md), sections 12 to 17.

## Reporting a change

A pull request says what changed, which commands were run and their results, what was not verified, and which decisions need a maintainer. Never claim that something works without having run the command and read the output.
