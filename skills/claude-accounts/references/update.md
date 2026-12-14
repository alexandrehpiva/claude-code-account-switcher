# Updates (step 0 of every use)

```sh
cca update check [--json] [--force]
cca update apply [--dry-run] [--json]
cca update config [--repository <url>|--clear-repository] [--interval-hours <n>] [--enable|--disable]
```

## What "newer" means

The highest strict release tag `vMAJOR.MINOR.PATCH` of the repository (prereleases and other tags are ignored) compared with the `version` of the installed `package.json`. Commits on `main` between tags are not offered. The check reads tags with `git ls-remote --tags --refs`; there is no API, no token, no telemetry.

## Behaviour

- Cached in `update-check.json` under `CCA_HOME` for `checkIntervalHours` (24 by default). `--force` ignores the cache. Offline or any failure: silent, status `unknown`, retried after 30 minutes.
- The repository is, in order: `repository` in `update.json`, the `origin` of the checkout (so a fork follows itself), the public default.
- Statuses: `up-to-date`, `update-available`, `unknown`, `disabled`. `--json` is stable.
- Nothing ever updates by itself. `cca update apply` works only on a clean checkout on the default branch whose `origin` matches the repository; it fetches tags, fast-forwards to the newest tag, runs `pnpm install --frozen-lockfile` and `pnpm build`, and restores the previous build and commit if anything fails. `--dry-run` shows the plan. It refuses (and says why) for a dirty tree, a detached head, another branch, no `origin` or a copy that is not a git checkout.

## What to do

1. Run `cca update check --json` at the start of the session.
2. `update-available`: tell the human the two versions, and update when safe (no swap running, no guard pause being diagnosed) with `cca update apply`; otherwise say why you did not.
3. After an update, re-run `cca guard status`; if auto-swap runs from a schedule, the job uses `dist/` and picks up the new build on its next run.
4. The skill itself is a symlink into the checkout (see `install.md`), so it is current after the update. If `skillStatus` in the output says the skill is a stale copy, replace it with the link.
5. A refusal such as `dirty-tree` is the human's work in progress: report it, do not discard it.
