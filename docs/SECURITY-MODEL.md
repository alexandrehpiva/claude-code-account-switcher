# Security model

This document explains what `cca` protects, from whom, how, and what it does not do. To report a vulnerability, follow [SECURITY.md](../SECURITY.md).

## What `cca` is, in security terms

`cca` is a local command line tool running as your macOS user. It has no server, no network listener and no telemetry. It handles OAuth credentials of Claude Code accounts: it copies them between the macOS Keychain items that Claude Code reads and a private vault in the same Keychain. Its power over your accounts is the same as any program you run as yourself; the design goal is that it never makes that power larger, leakier or harder to undo than it must be.

## Assets

| Asset                                                        | Where it lives                                                                                                           | Why it matters                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| OAuth credentials (access and refresh tokens)                | Keychain item `Claude Code-credentials` (the default login, owned by Claude Code) and `claude-accounts.<id>` (the vault) | Whoever holds a refresh token can use the account            |
| Identity (`oauthAccount`: email, account UUID, organization) | Key `oauthAccount` of `~/.claude.json`; copy inside the vault item                                                       | Personal data, and the other half of an account              |
| Backups of the default login                                 | Keychain items `claude-accounts.backup.<journal id>` (last 5 kept)                                                       | Contain a full credential                                    |
| Journal and state                                            | `~/.claude-accounts/journal/`, `swap-state.json`, `events.jsonl` and the other state files                               | Must stay free of secrets and reliable enough to undo a swap |
| Authorization to swap unattended                             | `auto.json`                                                                                                              | Decides whether `cca` may swap without you                   |

## Threats and responses

| Threat                                                                                    | Response                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A secret leaks through logs, events, journal, error text, notifications, tests or commits | Nothing in `cca` writes tokens or full emails to files: types and files carry only ids, a 6 hex account hash and a masked email (`u***@example.com`). Swap error text goes through a redactor that masks every value of the credential and identity. Notifications carry account labels only. Tests plant fictional secrets and scan every output and file for them.                                                                                   |
| A secret appears in a process argument list (`ps`)                                        | Writes of `cca`'s own Keychain items go through `/usr/bin/security -i` with the command on stdin, in small chunks. Reads use `find-generic-password -w` (the secret comes back on stdout). One documented exception below.                                                                                                                                                                                                                             |
| Two live owners of one refresh token (copying a login) break each other                   | `vault import` from a folder that stays alive is refused unless `--allow-shared-owner` is given, with a warning. The supported way to add an account is `vault login`, an independent login with its own token.                                                                                                                                                                                                                                        |
| A swap leaves a "hybrid" account (credential of one, identity of another)                 | Credential and identity are always written and verified together; a mismatch is a failure that restores the backup.                                                                                                                                                                                                                                                                                                                                    |
| A swap collides with Claude Code renewing its token                                       | `cca` takes its own exclusive lock (queueing for it when asked) and refuses to swap if the default login was written in the last 10 seconds; an urgent unattended swap uses a 2 second window instead, because the 10 second one is hit almost every time when many Claude Code processes run. Just before writing it re-reads the slot, so a token renewed after the backup is kept, and after writing it re-reads and verifies. Residual risk below. |
| A half-finished swap after a crash or error                                               | Journal before each step, backup in the Keychain, automatic restore of exactly what was touched, `cca swap --restore <journal>` for a failed restore, `cca swap --undo` for the last swap.                                                                                                                                                                                                                                                             |
| An agent, script or test swaps the real account by mistake                                | Real swaps need `--live`, an interactive terminal and a typed confirmation word. Tests use a temporary state folder and a file-based Keychain backend.                                                                                                                                                                                                                                                                                                 |
| Unattended swapping runs when it should not                                               | It is off until you run `cca auto enable`; it can be turned off with `cca auto disable`; a guard pause beats it.                                                                                                                                                                                                                                                                                                                                       |
| Claude Code changes an internal detail and `cca` writes the wrong thing                   | The guard checks each new version before auto-swap trusts it and pauses auto-swap on failure. See below.                                                                                                                                                                                                                                                                                                                                               |
| Another local user reads the state                                                        | State files written by `cca` are `0600` in a `0700` folder. The vault is in your login Keychain.                                                                                                                                                                                                                                                                                                                                                       |

## Invariants

These hold for every code path and are covered by tests.

1. **One live owner per credential.** A credential is either live in the default login or parked in the vault, never both as independent sources. The vault copy of the active account is a backup marked obsolete until the next return.
2. **Credential and identity move together.** An account is a credential plus an `oauthAccount` block. The swap writes both, verifies both, and restores both on failure.
3. **`~/.claude.json` is never rewritten whole.** The file is read, only the `oauthAccount` key is replaced, written to a temporary file, renamed, and read again. Other keys keep their values, order, indentation and mode.
4. **No secret in logs, events, journal, error messages, notifications or arguments.** Logs carry account ids and 6 hex hashes. The one exception to the arguments rule is described under "What `cca` does and does not do".
5. **Keychain writes of `cca` items use `/usr/bin/security -i` with the command on stdin.**
6. **Live actions need presence.** `--live`, an interactive terminal and a confirmation word are required for any command that reads or writes the real credential, except unattended swapping explicitly enabled in `auto.json`.
7. **A guard pause wins.** While paused, `cca auto --apply --unattended` swaps nothing. Your authorization in `auto.json` is left untouched; only `cca guard resume` clears the pause, and only if the last check passed.
8. **Failure never makes things worse.** A failed notification never undoes a swap. A failed swap restores the previous state. A refused swap changes nothing.

## What `cca` does and does not do

It does:

- read and write the Keychain items it owns (`claude-accounts.*`) and, during a swap, the default login item `Claude Code-credentials` and the `oauthAccount` key of `~/.claude.json`;
- run `claude` (for `claude -p /usage` measurements, `claude auth login` in `vault login`, `claude --version` in the guard) and `launchctl`, `ps`, `lsof` (open sessions) and `git` (guard self-heal);
- write a launchd agent for auto-swap and one for the guard, only when you ask for them;
- send a short text through the `wa` command if it is installed and connected.

It does not:

- open network connections of its own; there is no server or telemetry. The only traffic is that of the programs it starts (`claude`, `wa`);
- read or write any Keychain item other than the vault, its backups, the default login and, for a measurement or a login, the item of a folder it was told to use;
- ask for, print or store a password or a token; logins happen in your browser, run by you;
- read your messages or code; it only looks at the working folders of running `claude` sessions to apply the folder policy;
- copy a credential between two live locations unless you pass `--allow-shared-owner`;
- push, publish or modify any repository except in the guard self-heal described below.

**The argv exception.** When the default login item is larger than the `security -i` line limit (about 4 KB), `cca` writes it with `security add-generic-password ... -X <hex>` as arguments, which is exactly what Claude Code does for the same item. For a few milliseconds the value is visible to other processes of the same user in `ps`. Items that belong to `cca` always go through stdin. Credentials too large for even that path (the `-overflow-a/b` format of Claude Code) are refused rather than guessed.

## Fault handling, restore and undo

A swap has seven steps (lock, backup, return of the outgoing account, credential write, identity write, verify, commit). Each is recorded as started, done or failed in `~/.claude-accounts/journal/<timestamp>.json`.

- A step 3 to 6 failure triggers an automatic restore of exactly the parts that were written (credential, identity), re-read and compared with the backup. The journal records `rolled_back` and the reason. If the check after the write finds that another process overwrote the slot with a newer token of the outgoing account, that newer credential is restored (with the original identity) and stored in the vault instead of the older backup, so the outgoing account is not logged out.
- Step 7 (commit) rolls back only if the new state cannot be saved. Pruning old backups afterwards is best effort: a failure becomes a warning and never undoes a swap that succeeded.
- If the restore also fails, the journal records `restore_failed` and the backup stays in the Keychain. `cca swap --restore <journal id>` restores from it with you present. Token renewals made after the swap are lost in that case, so prefer `--undo` when possible.
- A stale lock (dead process or older than two minutes) is taken over and reported. Lock files are published atomically and creation, takeover and release share one atomic gate, so a live lock is never judged stale while it is being written and two processes never hold it at once. A `security` call that does not return within 20 seconds is killed and the step fails, so a hung Keychain cannot hold the locks. Unattended delivery also holds a run lock (`auto-run.lock`, same staleness rules) so that only one process at a time tries a swap; the others wait for it and then look at the state again.
- `cca swap --undo --live` swaps back to the outgoing account of the last committed swap, keeping the newest tokens. It refuses if the active account changed outside `cca` since.
- If an account is switched outside `cca` (for example with Claude Code's own account switch), `cca` detects it by comparing account hashes and adjusts its state; it never touches the Keychain or `~/.claude.json` while doing so.
- Unattended runs retry a non-urgent swap refused for a recent write (4 attempts, 15 seconds apart) and keep retrying an urgent one (blocked, at the ceiling, projected to run out, or at the threshold) with a short backoff for up to 5 minutes; they warn once if two runs in a row are fully refused or if an urgent swap hits its deadline, and warn once per failed pair of accounts. See [SMART-SWAP.md](SMART-SWAP.md), section 9.

Residual risk: between checking `~/.claude.json` and renaming it, and in the Keychain between the last read and the write, there is a window of milliseconds in which a token renewal by Claude Code could be overwritten; the check after the write catches it and restores the backup (or the newer outgoing token, if that is what overwrote the slot), except for a renewal that lands after that last read (SMART-SWAP.md, section 9, explains why that is acceptable). The worst case is that Claude Code sees the new account's credential and the lost renewal only forces a new renewal. `cca` cannot take Claude Code's own lock because that lock's path is not known, so it uses its own.

## Privacy of notifications

Notifications are short texts built from account labels and percentages. A label that contains an `@` is replaced by the account id, so an email address is never sent. Text goes to the `wa` command on its standard input, never in arguments. A failed or skipped notification becomes a fixed-text event in `events.jsonl`; the error output of the notifier command is discarded because it may contain arguments. See [INTEGRATIONS.md](INTEGRATIONS.md).

## Dependence on undocumented Claude Code internals, and the guard

Swapping relies on things Claude Code does not promise: the name of the Keychain item, how it writes it, its storage and refresh locks, the `oauthAccount` key, how a running process rereads its credential. They are internal and change between versions. The notes on what is observed, derived or inferred are in [skills/claude-accounts/references/claude-internals.md](../skills/claude-accounts/references/claude-internals.md).

The guard (`cca guard`) turns a silent break into a visible pause:

1. It finds the `claude` binary on `PATH` and the ones inside the VS Code extension folder, and reads their versions.
2. A version already verified is skipped. A new one is scanned for literal marks that the swap depends on (`find-generic-password`, `add-generic-password`, the argv overflow message, the lock names, `oauthAccount`, `CLAUDE_CONFIG_DIR`, `keychainOverflow`).
3. If every mark exists, three lab scripts run the new binary against fictional accounts and a local server and must report coherent results.
4. Any failure writes a pause with the reason, and `cca auto --apply --unattended` stops swapping until `cca guard resume`.

The routine check does not use an LLM. Only the self-heal does, and only once per version while paused: it creates a git worktree on a branch `guard/fix-<version>` and starts a headless Claude session with a minimal tool allow-list (read, edit, write, search, `git`, `pnpm`, `node`, `strings`, `ls`) and `git push` and `pnpm publish` denied. The session may fix the code, run the checks and merge the branch locally; it must not swap, log in, touch the real Keychain or push.

This is a permission brake, not a sandbox: allowing `node` and `pnpm` allows arbitrary code, so the guarantee also rests on the instructions in the prompt and on you reviewing the merge (`git log guard/fix-<version>`). If you do not want self-healing, run `cca guard check --no-heal`.

## Supply chain and development

Runtime dependencies are two exact-pinned packages (`commander`, `zod`). The install uses a lockfile and a minimum release age. Every pull request goes through the checks in `.github/workflows` (see [CONTRIBUTING.md](../CONTRIBUTING.md)). Contributor rules are in [SPEC.md](SPEC.md).
