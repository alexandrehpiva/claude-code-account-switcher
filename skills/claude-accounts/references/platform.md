# Is this machine supported?

Supported: **macOS** and **Linux through WSL2** (Ubuntu). Nothing else.

## Self-diagnosis (read-only)

```sh
uname -s                                   # Darwin = macOS, Linux = maybe WSL2
grep -qi microsoft /proc/version && echo wsl2   # Linux only
node --version                             # 24 or newer
command -v git pnpm claude                 # all three must exist
pwd                                        # on WSL2 it must not start with /mnt/
```

| Result                 | Meaning        | Action                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------------- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Darwin`               | macOS          | Proceed with [`install.md`](install.md).                                                                                                                                                                                                                                                                                                                                           |
| `Linux` and `wsl2`     | WSL2           | Proceed with [`install.md`](install.md); keep the checkout and `~/.claude` inside the Linux file system (not `/mnt/c`). Read `docs/WSL.md` for what is implemented in this version.                                                                                                                                                                                                |
| `Linux` without `wsl2` | Native Linux   | Not supported by the project. The pieces that do not depend on the platform (registry, meter, policy, `cca auto simulate`) run; the vault and the schedulers may not. Tell the human plainly; do not promise swapping. The honest option is to try WSL2-style behaviour from `docs/WSL.md` in a fork and offer the result upstream (see [`contribute-fix.md`](contribute-fix.md)). |
| Windows without WSL    | Native Windows | Not supported. Install WSL2 with Ubuntu and run everything inside it.                                                                                                                                                                                                                                                                                                              |
| Anything else          | Unsupported    | Say so and stop.                                                                                                                                                                                                                                                                                                                                                                   |

Node older than 24, a missing `git` or `pnpm`: install them first (the installer says which are missing). A missing `claude` means Claude Code is not installed: nothing here works without it.

If a command the tool needs does not exist on this machine (for example `launchctl` on Linux), that is the platform answer above, not a bug to work around by hand.
