# Running on Linux and WSL2

The Claude Code Account Switcher was written for macOS. This guide lists exactly where the code assumes macOS, what already works on Linux, and what has to change to run the full feature set on Linux, including WSL2 with Ubuntu.

Status of this port: the test suite and the isolated smoke test run on Ubuntu 24.04. Hot swapping the real login on Linux is not implemented yet; the plan is below.

## What works on Linux today

Checked on Ubuntu 24.04 in a container with Node 24 and pnpm 11:

- `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm build`.
- `pnpm test`: the whole suite passes. Tests use a file keychain backend and temporary folders.
- `pnpm smoke`: builds and packs the CLI, installs the tarball in a temporary folder and exercises it with the file keychain backend and a fake `launchctl`. It never touches your real login.
- The registry, usage meter, policy and `cca auto simulate` do not depend on macOS.

## Where the code assumes macOS

| Area                | Files                                                                                                | Assumption                                                                                                                                                                                                                                               |
| ------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Credential store    | `src/keychain/security-cli-keychain.ts`, `src/keychain/factory.ts`                                   | The only real backend runs `/usr/bin/security`. The default backend is the macOS Keychain; the other backend (`CCA_KEYCHAIN_BACKEND=file`) is a sandbox for fictional accounts, not the real Claude Code login.                                          |
| Login slot          | `src/swap/constants.ts` (`SLOT_SERVICE`), `src/swap/swapper.ts`                                      | The slot is the Keychain item `Claude Code-credentials`. On Linux, Claude Code keeps its login in `~/.claude/.credentials.json` (mode 0600), not in a keychain. Confirm on your machine: log in with `claude`, then `ls -l ~/.claude/.credentials.json`. |
| Schedules           | `src/auto/schedule.ts`, `src/guard/schedule.ts`, `src/router/router-service.ts`, `src/core/paths.ts` | launchd: plists in `~/Library/LaunchAgents` loaded with `launchctl bootstrap gui/<uid>`.                                                                                                                                                                 |
| CLI wiring          | `src/cli/auto-commands.ts`, `src/cli/guard-commands.ts`, `src/cli/router-commands.ts`                | Read the uid for `launchctl` and fail without it.                                                                                                                                                                                                        |
| Keychain name check | `src/guard/keychain-name-probe.ts`, `src/guard/lab/*`                                                | The guard verifies the Keychain item naming scheme of Claude Code; Linux has none.                                                                                                                                                                       |
| Process listing     | `src/auto/open-folders.ts`                                                                           | Needs `ps` and `lsof`. Both exist on Linux, but `lsof` is not installed by default: `sudo apt install lsof procps`.                                                                                                                                      |

Already portable: accounts kept in their own `CLAUDE_CONFIG_DIR` folders store the login as `<folder>/.credentials.json`, and the folder source of `cca vault import` reads that file name (`src/swap/vault.ts`, `CREDENTIALS_FILE_NAME`).

## What has to change

Work in this order, one commit per step, tests first.

1. **A Linux credential backend** in `src/keychain/`, selected by `CCA_KEYCHAIN_BACKEND=claude-file` or by platform in `factory.ts`:
   - the slot service `Claude Code-credentials` maps to `~/.claude/.credentials.json` (honour `CCA_USER_HOME`);
   - every other service (vault items `claude-accounts.<id>` and backups) maps to files in a 0700 folder under the state directory, one 0600 file per item, written atomically (reuse the logic of `FileKeychain`);
   - `modifiedAt` returns the file `mtime`, which the recent-write guard of the swap uses;
   - the slot file is rewritten in place with the same atomic write, keeping mode 0600.
     The vault is then plain files protected by permissions only, weaker than the macOS Keychain. Say so in `docs/SECURITY-MODEL.md`. An optional second backend using `secret-tool` (libsecret) is possible but needs a desktop session, which WSL2 usually lacks.
2. **Schedulers**: add a systemd user backend next to the launchd one. Generate `~/.config/systemd/user/cca-auto.service` and `cca-auto.timer` (`OnUnitActiveSec=60s`), the same for the guard, and manage them with `systemctl --user daemon-reload`, `enable --now` and `disable --now`. Pass the same `PATH` (node, `claude`, `wa`) with `Environment=`. A cron fallback (`* * * * *`) is acceptable when systemd is unavailable.
3. **The router service** as a systemd user service with `Restart=always`, same ports and loopback rules.
4. **The limit hook** (`scripts/on-limit-hook.sh`) uses zsh. Either install zsh (`sudo apt install zsh`) or port the script to POSIX `sh` and keep its tests (`tests/on-limit-hook.test.ts`).
5. **Guard**: skip the Keychain name probe and its lab on Linux, and report that status in `cca guard status`.
6. **Docs and CI**: platform notes in the README, a Linux row in `docs/ARCHITECTURE.md`, and keep the Linux CI job required.

## WSL2 setup

1. Use Ubuntu inside WSL2 and install Claude Code there. A Claude Code installed in Windows keeps a separate login.
2. Keep the repository and all state on the Linux file system (`~`), not under `/mnt/c`: permissions of 0600 are not honoured there.
3. Enable systemd in `/etc/wsl.conf`, then run `wsl --shutdown` from Windows and reopen Ubuntu:

   ```ini
   [boot]
   systemd=true
   ```
4. Let user units run without an open session: `loginctl enable-linger "$USER"`.
5. WSL2 stops its virtual machine when nothing is running, which also stops timers. Keep a terminal open while you rely on automatic swapping, or run `wsl.exe --exec sleep infinity` from a Windows scheduled task at login.
6. Install the tools: `sudo apt install git curl ca-certificates lsof procps zsh`, Node 24 (NodeSource or nvm), then `npm i -g pnpm@11.0.8` and the GitHub CLI.

## Verifying the port

- `pnpm check`, `pnpm test:coverage` and `pnpm smoke` pass on Linux.
- With a throwaway home (`CCA_USER_HOME`, `CCA_HOME`) and fictional credentials, `cca swap work-b --live` on the new backend changes `.credentials.json` and the `oauthAccount` block of `.claude.json` together, and `cca swap --undo --live` restores them.
- `cca auto install-schedule` creates the timer and `systemctl --user list-timers` shows it.
- Only after all of that, repeat once with your real accounts, with Claude Code idle, and keep `cca swap --undo --live` at hand.
