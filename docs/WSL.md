# Linux and WSL2 guide

`cca` runs on Linux, including Ubuntu under WSL2, with the same commands as on macOS. This guide covers what differs, how to set it up, and what has and has not been verified.

## What differs from macOS

| Topic             | macOS                                         | Linux and WSL2                                                                                                          |
| ----------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Default login     | Keychain item `Claude Code-credentials`       | File `~/.claude/.credentials.json` (mode `0600`)                                                                        |
| Vault and backups | Keychain items                                | One `0600` file per item in `~/.claude-accounts/vault` (folder `0700`). **Not encrypted at rest**                       |
| Account folders   | Keychain item named after the folder          | `<folder>/.credentials.json`                                                                                            |
| Scheduler         | launchd agents in `~/Library/LaunchAgents`    | systemd user units in `~/.config/systemd/user`                                                                          |
| Guard             | Keychain marks and the Keychain item name lab | Those checks are skipped (`cca guard status` lists them); it also checks that the binary still uses `.credentials.json` |
| VS Code extension | `~/.vscode/extensions`                        | `~/.vscode-server/extensions` (remote and WSL) and `~/.vscode/extensions`                                               |
| VS Code terminal  | `terminal.integrated.env.osx`                 | `terminal.integrated.env.linux`                                                                                         |
| Open sessions     | `ps` and `lsof`                               | Read from `/proc`; `lsof` is not needed                                                                                 |

The platform is detected automatically. `CCA_KEYCHAIN_BACKEND=file` is still the sandbox for fictional accounts.

The vault is weaker than the macOS Keychain: anything that runs as your user can read the files, and so can anyone who can read your disk. That is the same protection Claude Code gives its own login on Linux. Read [SECURITY-MODEL.md](SECURITY-MODEL.md) before you rely on it.

## Set up WSL2 (Ubuntu)

1. Install Claude Code **inside** Ubuntu and log in there. A Claude Code installed on Windows keeps a separate login that `cca` does not touch.
2. Keep the repository, `~/.claude` and `~/.claude-accounts` on the Linux file system, not under `/mnt/c`, where file permissions are not enforced.
3. Turn systemd on. In `/etc/wsl.conf` (`sudo nano /etc/wsl.conf`), keeping any other section:

   ```ini
   [boot]
   systemd=true
   ```

   Then run `wsl --shutdown` in Windows PowerShell and open Ubuntu again. `systemctl --user show-environment` must answer without an error.
4. Let your user services run without an open session: `loginctl enable-linger "$USER"`.
5. Install the tools: `sudo apt install git curl ca-certificates procps`, Node 24 or newer, and `pnpm`.
6. Build and check:

   ```sh
   pnpm install
   pnpm build
   node dist/cli/main.js status
   ```

WSL2 stops the whole virtual machine when no Windows process is using it, and that stops the timers and the router too. Keep a terminal open while you rely on them, or start `wsl.exe --exec sleep infinity` from a Windows scheduled task at logon. Lingering alone does not keep the virtual machine running.

## Add accounts and swap

The commands are the same as on macOS. `cca vault login <id>` runs `claude auth login` in a temporary folder and stores the result; under WSL2 open the printed address in your Windows browser. `cca vault import <id> --from slot` takes the login in `~/.claude/.credentials.json`; `--from <folder>` takes `<folder>/.credentials.json`.

Real swaps need `--live`, an interactive terminal and the confirmation word, as on macOS. To rehearse, point `CCA_USER_HOME` and `CCA_HOME` at a temporary folder with fictional logins: the Linux backend then works only inside that folder and needs no `--live`.

`cca` writes the login file by replacing it atomically with a new `0600` file. It refuses to write when `~/.claude/.credentials.json` is a symbolic link or not a regular file, so keep a real file there.

## Schedules and router

```sh
cca auto enable
cca auto install-schedule    # cca-auto.service + cca-auto.timer
cca guard install-schedule   # cca-guard.service + .timer + .path
cca router install           # cca-router.service (Restart=always)
systemctl --user list-timers 'cca-*'
```

If the systemd user manager does not answer, the install commands stop with the steps above and write no unit. `uninstall-schedule` and `router uninstall` also work without systemd; they then only remove the files.

The units run `node` by absolute path with the `PATH` found at install time. After you move or upgrade Node or Claude Code, run the install command again. Logs are in `~/.claude-accounts` (`auto.log`, `guard.log`, `router.launchd.log`, the same names as on macOS), and `journalctl --user -u cca-auto.service` shows systemd's own messages. Like launchd, systemd does not rotate these files; `auto.log` is trimmed by the scheduled run.

The limit hook (`scripts/on-limit-hook.sh`) is plain POSIX `sh`.

## Notifications

On WSL2 the desktop notification is a Windows toast (or a tray balloon), made through `powershell.exe`; on another Linux it is `notify-send`. Check with `cca notify status` and `cca notify test`. `CCA_NOTIFY_OS=off` turns the desktop channel off, and a scheduled job keeps that variable, and `CCA_AUTO_BURN_EXPIRING`, when it was set at install time.

## What was verified

In an Ubuntu 24.04 container (arm64) with systemd as the first process, Node 24 and pnpm 11:

- `pnpm install`, `pnpm check` (lint, type check, tests with coverage, build) and `pnpm smoke`.
- A real swap and undo with fictional logins in a temporary home on the Linux backend: the login file and the `oauthAccount` block changed together and came back, with modes `0600` and `0700`.
- Installing the auto, guard and router units, `systemd-analyze verify` on all of them, the timers and the router running, the path unit starting the guard when an extension folder appeared, and uninstalling.
- The message and the absence of unit files for a user without a systemd user manager.
- `cca guard check` against Claude Code 2.1.346 for Linux arm64, both the npm package and the binary inside the VS Code extension, and that its process is named `claude`.

**Not verified:**

- A real WSL2 installation on Windows, including the virtual machine shutting down and coming back.
- x86-64.
- A real account: `vault login`, usage measurement, a swap seen by a live session, and the router with real traffic.
- Services surviving a reboot, and WhatsApp notifications.
- Windows toasts and dialogs from a real WSL2, including from a systemd service.

Repeat the first real swap with Claude Code idle and keep `cca swap --undo --live` at hand.
