# Install from zero (macOS and WSL2)

Run [`platform.md`](platform.md) first: if the machine is not macOS or WSL2, stop and follow what it says. Never ask the human for a password or token; every login happens in their browser. Examples use the fictional ids `work-a`, `work-b` and `personal`.

## 1. Get the CLI

Preferred, one command (macOS and WSL2; it checks git, Node 24 or newer and pnpm 11, refuses to clone under `/mnt/` on WSL2, and never logs in or touches a Keychain):

```sh
curl -fsSL https://raw.githubusercontent.com/alexandrehpiva/claude-code-account-switcher/main/scripts/install.sh | sh
```

It clones into `~/.local/share/claude-code-account-switcher` (`CCA_INSTALL_DIR` changes it, `CCA_REPO_URL` points it at a fork), runs `pnpm install --frozen-lockfile` and `pnpm build`, links `cca` into `~/.local/bin` (`CCA_BIN_DIR`) and links the skill into `~/.claude/skills/claude-accounts` (`CCA_SKILLS_DIR`, or `--no-skill`). Make sure `~/.local/bin` is on the `PATH`.

By hand, the same thing:

```sh
git clone https://github.com/alexandrehpiva/claude-code-account-switcher.git
cd claude-code-account-switcher
pnpm install --frozen-lockfile && pnpm build
npm link            # or pnpm link --global
cca --help
```

## 2. Keep the skill current

The installer symlinks `~/.claude/skills/claude-accounts` to `skills/claude-accounts` in the checkout, so a `git pull` or `cca update apply` updates the skill too. A copy (`cp -R`) goes stale: `cca update check` reports it, and the fix is to replace the copy with the link (`ln -sfn <checkout>/skills/claude-accounts ~/.claude/skills/claude-accounts`).

## 3. Register the MCP server (so agents can swap in an emergency)

```sh
claude mcp add cca -s user -- cca mcp
```

The tools are `cca_status`, `cca_recommend`, `cca_swap`, `cca_undo` and `cca_setting`. The MCP server needs `cca` on the `PATH` of the session that starts it.

## 4. Register the accounts (the human logs in)

Each command opens the browser login; tell the human which account to sign in with and wait. These refuse to run without an interactive terminal; ask the human to run them in theirs if needed.

```sh
cca vault import <id-of-logged-in-account> --from slot --live   # the account logged in now
cca vault login <id> --live                                      # once per additional account
cca accounts set-class <id> work                                 # or: personal
cca policy init
```

For auto-swap each parked account also needs a measurement folder: `CLAUDE_CONFIG_DIR=<folder> claude auth login` (the human signs in), then `cca discover --folder <folder> --save`.

## 5. Rehearse, then (only if the human asks) automate

```sh
cca swap <id> --dry-run
cca auto enable --authorized-by "<who asked, where>"
cca auto install-schedule
cca guard install-schedule
```

`cca auto enable` turns on the smart rule, including `burnExpiring` (on by default: an account whose week is about to reset is used to the end; `--no-burn-expiring` turns it off). Tell the human this is on. On WSL2 the schedulers follow `docs/WSL.md`; read it before running the `install-schedule` commands and report what it says is not implemented instead of improvising.

## 6. Verify

```sh
cca status
cca auto config
cca guard status
cca update check
```

Inside the checkout `pnpm check` runs lint, typecheck and tests (a temporary `CCA_HOME` and `CCA_KEYCHAIN_BACKEND=file`; never the real login).

## When a step fails

Follow [`contribute-fix.md`](contribute-fix.md) if the cause is in the tool and not in the human's setup.
