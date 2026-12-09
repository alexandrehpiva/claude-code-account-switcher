# Guard self-heal (the headless session script)

## When and how it starts

`cca guard check` paused for a new version (or `cca guard heal` was run by hand), swapping is paused, and **there has been no attempt for that version yet**. The conditions, in order:

1. Swapping must be paused and the pause must be linked to a Claude Code version.
2. The version must not be in the `healed` list of `guard.json` (one attempt per version, no loop).
3. There must be a Claude account with headroom, chosen by the same logic as `cca run --auto`. If there is none, the attempt is **not spent**: it is deferred and asked again after an hour at most.

Then `cca` marks the version as attempted in `guard.json` before launching, creates a git worktree on the branch `guard/fix-<version>` (from `main`, in a worktree folder next to the repository) and starts in the background, detached:

```
cca run --auto --urgency background --quiet --folder <worktree> -- claude -p <prompt> \
  --permission-mode acceptEdits --allowedTools ... --disallowedTools ...
```

The launcher picks the account with headroom. The log is `~/.claude-accounts/guard-heal/heal-<version>.log`. If the worktree cannot be created, the attempt is spent, an event is written and a notification is sent. This needs a git checkout of the repository with its dependencies installed.

The prompt contains the version, the pause reason, the diagnostic of the check, the paths, the steps below, the limits below, and the text of this skill (`SKILL.md` and the references `self-heal.md`, `claude-internals.md` and `diagnose.md`).

## What the session may do

Read and edit the worktree; run `git` (except `push`), `pnpm`, `node`, `strings` and `ls`; read the new binary; run `cca guard check --force --no-heal`, `cca guard resume` and `cca guard notify --text`.

Allowed tools: `Read`, `Edit`, `Write`, `Glob`, `Grep`, `Bash(git:*)`, `Bash(pnpm:*)`, `Bash(node:*)`, `Bash(strings:*)`, `Bash(ls:*)`. Denied: `Bash(git push:*)` and `Bash(pnpm publish:*)`.

## What it must not do, and how that is enforced

It must not swap a real account, log in, touch the real Keychain, `~/.claude.json`, `~/.claude` or `~/.claude-accounts` beyond what `cca` itself does in the commands above, push, touch other repositories, or ask for a secret.

Enforcement: a minimal `--allowedTools`, an explicit `--disallowedTools` for push and publish, and the instructions in the prompt. This is a permission brake, **not a sandbox**: `Bash(node:*)` and `Bash(pnpm:*)` can run arbitrary code, so the guarantee against a real swap also depends on the prompt and on the merge being reviewable afterwards (the diff of the branch).

## The script (the prompt tells the session to follow it)

1. Understand what changed: this skill, `references/diagnose.md`, the new binary, the labs.
2. In the worktree: `pnpm install --frozen-lockfile --prefer-offline` (a worktree starts without `node_modules`); fix the code; `pnpm check` green; `pnpm build`; run `node <worktree>/dist/cli/main.js guard check --force --no-heal` against the new binary until it passes. Commit with Conventional Commits.
3. If everything passed: `git -C <repo> merge --no-ff guard/fix-<version>`, `pnpm -C <repo> build`, `cca guard check --force --no-heal`, `cca guard resume`, then `cca guard notify --text '<summary of what changed>'`.
4. If it did not pass: no merge, stay paused, and `cca guard notify --text '<diagnosis: what changed, what was tried, what is missing>'`.

## Afterwards

Review the merge (`git log guard/fix-<version>`). Removing the worktree is manual (`git worktree remove <worktree>`). To avoid self-heal entirely, use `cca guard check --no-heal`.
