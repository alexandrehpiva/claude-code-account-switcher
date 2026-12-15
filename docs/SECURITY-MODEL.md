# Security model

This document explains what `cca` protects, from whom, how, and what it does not do. To report a vulnerability, follow [SECURITY.md](../SECURITY.md).

## What `cca` is, in security terms

`cca` is a local command line tool running as your user, on macOS or Linux (including WSL2). It has no telemetry. By default it has no server and no network listener; the only exception is the optional local router (see "The local router" below), which you install explicitly and which listens on the loopback interface only. It handles OAuth credentials of Claude Code accounts: it copies them between the place Claude Code reads (Keychain items on macOS, `.credentials.json` on Linux) and a private vault (the same Keychain on macOS, private files on Linux). Its power over your accounts is the same as any program you run as yourself; the design goal is that it never makes that power larger, leakier or harder to undo than it must be.

## Assets

| Asset                                                        | Where it lives                                                                                                           | Why it matters                                               |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| OAuth credentials (access and refresh tokens)                | Keychain item `Claude Code-credentials` (the default login, owned by Claude Code) and `claude-accounts.<id>` (the vault) | Whoever holds a refresh token can use the account            |
| Identity (`oauthAccount`: email, account UUID, organization) | Key `oauthAccount` of `~/.claude.json`; copy inside the vault item                                                       | Personal data, and the other half of an account              |
| Backups of the default login                                 | Keychain items `claude-accounts.backup.<journal id>` (last 5 kept)                                                       | Contain a full credential                                    |
| Journal and state                                            | `~/.claude-accounts/journal/`, `swap-state.json`, `events.jsonl` and the other state files                               | Must stay free of secrets and reliable enough to undo a swap |
| Authorization to swap unattended                             | `auto.json` (none = the built-in default, on)                                                                            | Decides whether `cca` may swap without you                   |
| Modes, exclusions and priority                               | `auto-modes.json`, `priority.json`                                                                                       | Narrow or steer what `cca` does alone; they grant no power   |

On Linux the credential assets are files: the default login is `~/.claude/.credentials.json`, and vault items and backups are files in `~/.claude-accounts/vault`.

## Linux: files instead of a Keychain

Linux has no equivalent that works in every session (WSL2 usually has no secret service), and Claude Code itself keeps its login in a file there. So:

- **No encryption at rest.** The protection is file permissions only: `0600` files in a `0700` folder. Any process running as you, root, and anyone who can read the disk or a backup of it can read every stored account. This is weaker than the macOS Keychain. Use disk encryption, and keep the state folder out of backups and synced folders.
- **More copies of credentials on disk** than Claude Code alone would make: one per stored account and up to five backups.
- Every write goes to a new file created exclusively with mode `0600` and is renamed into place. The vault folder must be a real directory owned by you; a symbolic link there is refused. A default login that is a symbolic link or not a regular file is refused, never followed.
- There is no `security` process, so the argv exception below does not apply.
- On WSL2, keep the state on the Linux file system: under `/mnt/c` permissions are not enforced.
- `--live` and the typed confirmation apply to the real home. In a temporary home the Linux backend cannot reach your real login.
- Unit files hold paths and `cca` variables only, no secret. Values are quoted and escaped, and a value with a control character is refused, so a path cannot add directives to a unit.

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
| Unattended swapping runs when it should not                                               | It is on by default, by decision (ADR 0003), because swapping before a limit is what `cca` is for. You can turn it off with `cca auto disable` (or the app), and an `auto.json` that says off is never switched on by `cca`. A guard pause beats it. The first run tells you once; `cca auto status` warns while there is no file.                                                                                                                     |
| Claude Code changes an internal detail and `cca` writes the wrong thing                   | The guard checks each new version before auto-swap trusts it and pauses auto-swap on failure. See below.                                                                                                                                                                                                                                                                                                                                               |
| Another local user reads the state                                                        | State files written by `cca` are `0600` in a `0700` folder. The vault is in your login Keychain on macOS and in that folder, unencrypted, on Linux.                                                                                                                                                                                                                                                                                                    |

## Invariants

These hold for every code path and are covered by tests.

1. **One live owner per credential.** A credential is either live in the default login or parked in the vault, never both as independent sources. The vault copy of the active account is a backup marked obsolete until the next return.
2. **Credential and identity move together.** An account is a credential plus an `oauthAccount` block. The swap writes both, verifies both, and restores both on failure.
3. **`~/.claude.json` is never rewritten whole.** The file is read, only the `oauthAccount` key is replaced, written to a temporary file, renamed, and read again. Other keys keep their values, order, indentation and mode.
4. **No secret in logs, events, journal, error messages, notifications or arguments.** Logs carry account ids and 6 hex hashes. The one exception to the arguments rule is described under "What `cca` does and does not do".
5. **On macOS, Keychain writes of `cca` items use `/usr/bin/security -i` with the command on stdin.**
6. **Live actions need presence.** `--live`, an interactive terminal and a confirmation word are required for any command that reads or writes the real credential, except unattended swapping, which is on unless `auto.json` turns it off (ADR 0003).
7. **A guard pause wins.** While paused, `cca auto --apply --unattended` swaps nothing. Your setting in `auto.json` (or the default) is left untouched; only `cca guard resume` clears the pause, and only if the last check passed.
8. **Failure never makes things worse.** A failed notification never undoes a swap. A failed swap restores the previous state. A refused swap changes nothing.

## Automatic swap is on by default

Decision (ADR 0003): with no `auto.json`, unattended swapping is on. The reason is the purpose of the tool: an account swapped before it hits its limit. What this does and does not give:

- **Who can turn it off.** You, with `cca auto disable`, `settings set autoSwap false` or the app. Turning it off needs no confirmation and persists in `auto.json`. Nothing but you turns it back on: an `auto.json` that is off is never switched on by `cca`, and `autoSwap=true` in the app mode still asks for your confirmation.
- **The guard pause wins.** While the guard has paused swapping, nothing is swapped, default or not.
- **Nothing is written by the default.** With no file, nothing in `auto.json` is created by `cca` on its own. The only thing written on the first run is a marker in `auto-modes.json` and one event, to tell you once.
- **It still needs the monitor.** Swaps happen only when the schedule (`cca auto install-schedule`) or the Claude Code limit hook runs `cca`. Neither is installed by the default or by the installer.
- **What stays as it was.** Folder policy, reservations, exclusions and the swap's own checks (journal, backup, identity, restore) are unchanged.

## What `cca` does and does not do

It does:

- read and write the Keychain items it owns (`claude-accounts.*`) and, during a swap, the default login item `Claude Code-credentials` and the `oauthAccount` key of `~/.claude.json`;
- run `claude` (for `claude -p /usage` measurements, `claude auth login` in `vault login`, `claude --version` in the guard), `launchctl`, `ps` and `lsof` on macOS or `systemctl` and `loginctl` on Linux, `ps` (wake records) and `git` (guard self-heal);
- write a launchd agent or systemd user units for auto-swap, the guard and the router, only when you ask for them;
- send a short text through the `wa` command if it is installed and connected.

It does not:

- open network connections of its own, except the optional router, which forwards Claude Code's own requests to Anthropic and nothing else; there is no telemetry. Without the router, the only traffic is that of the programs it starts (`claude`, `wa`);
- read or write any Keychain item other than the vault, its backups, the default login and, for a measurement or a login, the item of a folder it was told to use;
- ask for, print or store a password or a token; logins happen in your browser, run by you;
- read your messages or code; it only looks at the working folders of running `claude` sessions to apply the folder policy;
- copy a credential between two live locations unless you pass `--allow-shared-owner`;
- push, publish or modify any repository except in the guard self-heal described below.

**The argv exception.** When the default login item is larger than the `security -i` line limit (about 4 KB), `cca` writes it with `security add-generic-password ... -X <hex>` as arguments, which is exactly what Claude Code does for the same item. For a few milliseconds the value is visible to other processes of the same user in `ps`. Items that belong to `cca` always go through stdin. Credentials too large for even that path (the `-overflow-a/b` format of Claude Code) are refused rather than guessed.

## The app mode

A graphical app can run `cca` with `--events jsonl` and confirm an action with a button in its window instead of the typed word. The terminal lock is not changed. The app mode exists only on a closed list of commands, is never a default, and is never used by hooks, schedulers, the router, the guard or `cca mcp` (tests check each of these). Each confirmation is bound to a single-use nonce with a short life, the state is checked again after it, and every action is recorded with origin `app` and no secret. A same-user program that speaks the protocol can confirm: the owner accepted that for the app. The analysis, with replay, race, agent and same-user cases, is in [adr/0001-app-mode-confirmation.md](adr/0001-app-mode-confirmation.md).

## Priority, modes and exclusions

None of these gives `cca` more power than the authorization already in `auto.json`. A priority only chooses which account the unattended run keeps in the slot for a limited time (15 minutes to 72 hours): `cca priority start` is refused with `not-authorized` unless unattended swapping is already on, and the hard limits still stand above it (the guard pause, the folder policy, the reservations and the exclusions). In the app mode, starting a priority asks for the owner's confirmation (`priority-start`), whose text says when it ends and what it overrides; stopping or extending one asks nothing, because it only gives control back to the normal rule or moves a deadline that was already agreed. Notify-only is a narrowing: with it on, the decision is made and announced but no swap is made by the run. Excluding an account (`account set-auto-swap <id> off`) only removes it from what `cca` may choose alone, and asks nothing for the same reason. A swap the owner makes by hand ends a priority, and its confirmation says so first. The files are written atomically with mode `0600`, hold no secret, and an invalid one is ignored (the normal rule decides) and never rewritten blindly.

## The local router

`cca router` is the only part of `cca` that listens on a socket. It is optional (off until `cca router install`), and it sits on the path of Claude Code's requests, which carry the OAuth credential. That makes it worth its own threat model.

| Threat                                                                               | Response                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Another machine or network reaches the router                                        | It binds `127.0.0.1` only and also refuses any connection whose remote address is not loopback.                                                                                                                                                                                        |
| A web page in your browser sends requests to `127.0.0.1` (DNS rebinding, cross-site) | Any request with an `Origin` header is refused (`403`), and the `Host` header must be exactly `127.0.0.1:<port>` or `localhost:<port>`; a rebinding host name fails that check. Claude Code itself sends neither an `Origin` nor a foreign `Host`.                                     |
| The router is used as an open proxy, or its destination is redirected                | The upstream is a constant (`https://api.anthropic.com`). Nothing in a request (path, query, header, absolute-form target) chooses the destination: only relative paths are accepted (an absolute target gets `400`), and the `Host` header sent upstream is always Anthropic's.       |
| The credential Claude Code sends is stored, logged or altered                        | Headers and bodies are piped through without being parsed or kept. `router.log` and `router-state.json` hold times, a route, a reason code, a path and a status, never a header value or a body; the tests plant fictional tokens and bodies and scan both files for them.             |
| A response is changed or held back                                                   | Responses are piped with their own headers (content encoding included) and are not buffered, so streaming works. The router never rewrites a status, header or body, including the plan-limit `429`.                                                                                   |
| A test hook redirects real credentials to another host                               | `CCA_ROUTER_UPSTREAM_URL`, used by tests and lab runs, is accepted only as an `http` address on a loopback host; any other value stops `cca router serve` before it listens. The scheduled service is never given this variable.                                                       |
| The router breaks Claude Code when it is down                                        | New sessions cannot connect while it is down. launchd (`KeepAlive`) or systemd (`Restart=always`) restarts it, `cca guard status` reports its health without pausing swapping, and `cca router uninstall` restores `settings.json` and removes the agent or unit.                      |
| `router install` or `uninstall` damages `settings.json`                              | One lock, a backup of the file, an install-state file that records what was there before, atomic writes that keep the file mode, and a restore that only touches keys that are still the ones `cca` wrote. An invalid `settings.json` or state file stops the command without a write. |

What the router does not do: it does not read, store or send the credential anywhere other than to Anthropic as part of the client's own request; it does not decide or perform a swap; it does not retry, rewrite or block requests.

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
2. A version already verified is skipped. A new one is scanned for literal marks that the swap depends on (`find-generic-password`, `add-generic-password`, the argv overflow message, the lock names, `oauthAccount`, `CLAUDE_CONFIG_DIR`, `keychainOverflow`). The Keychain marks apply to macOS; Linux checks `.credentials.json` instead.
3. If every mark exists, three lab scripts run the new binary against fictional accounts and a local server and must report coherent results.
4. Any failure writes a pause with the reason, and `cca auto --apply --unattended` stops swapping until `cca guard resume`.

The routine check does not use an LLM. Only the self-heal does, and only once per version while paused: it creates a git worktree on a branch `guard/fix-<version>` and starts a headless Claude session with a minimal tool allow-list (read, edit, write, search, `git`, `pnpm`, `node`, `strings`, `ls`) and `git push` and `pnpm publish` denied. The session may fix the code, run the checks and merge the branch locally; it must not swap, log in, touch the real Keychain or push.

This is a permission brake, not a sandbox: allowing `node` and `pnpm` allows arbitrary code, so the guarantee also rests on the instructions in the prompt and on you reviewing the merge (`git log guard/fix-<version>`). If you do not want self-healing, run `cca guard check --no-heal`.

## Supply chain and development

Runtime dependencies are two exact-pinned packages (`commander`, `zod`). The install uses a lockfile and a minimum release age. Every pull request goes through the checks in `.github/workflows` (see [CONTRIBUTING.md](../CONTRIBUTING.md)). Contributor rules are in [SPEC.md](SPEC.md).
