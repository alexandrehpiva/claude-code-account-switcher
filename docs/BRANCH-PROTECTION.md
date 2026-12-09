# Branch protection and repository settings

`scripts/configure-github.sh` applies the repository configuration described here with the GitHub API (`gh api`). A repository administrator runs it once, after creating the repository and pushing `main`.

## Running it

```sh
gh auth login                                   # an account with admin rights on the repository
scripts/configure-github.sh --dry-run alexandrehpiva/claude-code-account-switcher   # prints the gh api calls, executes nothing
scripts/configure-github.sh alexandrehpiva/claude-code-account-switcher             # applies the settings
```

The script is idempotent: running it again re-applies the same settings. Merge the first pull request that contains `.github/workflows/ci.yml` before relying on the required checks, because GitHub only offers a status check as required after it has run at least once.

## What it configures

| Setting                                       | Value                                                                                                                             | Why                                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `develop` branch                              | created from the default branch if missing                                                                                        | Integration branch; `main` stays stable                                                      |
| Pull request required on `main` and `develop` | yes, 1 approving review                                                                                                           | No direct pushes; every change is reviewed                                                   |
| Dismiss stale reviews                         | yes                                                                                                                               | A new push needs a new look                                                                  |
| Required status checks                        | `lint`, `typecheck`, `test (ubuntu-latest)`, `build`, `gitleaks`, `audit`, `commitlint`, `pr-message` (branch must be up to date) | Same job names as `.github/workflows/ci.yml`                                                 |
| Conversation resolution                       | required                                                                                                                          | Review comments are not left open                                                            |
| Linear history                                | required                                                                                                                          | Pairs with squash merging                                                                    |
| Force pushes and branch deletion              | blocked                                                                                                                           | History cannot be rewritten or lost                                                          |
| Enforce for administrators                    | off                                                                                                                               | Lets a maintainer unblock an emergency; use sparingly                                        |
| Merge methods                                 | squash only                                                                                                                       | One Conventional Commit per pull request                                                     |
| Delete branch on merge                        | on                                                                                                                                | Keeps the branch list clean                                                                  |
| Fork pull request workflows                   | require approval for first-time contributors                                                                                      | Fork pull requests are welcome; a maintainer checks the first run before it uses runner time |
| Dependabot alerts                             | enabled                                                                                                                           | Vulnerable dependencies are reported                                                         |
| Secret scanning and push protection           | enabled                                                                                                                           | Pushes containing known secret patterns are blocked                                          |
| Private vulnerability reporting               | enabled                                                                                                                           | Matches `SECURITY.md`                                                                        |

The `test (macos-latest)`, `smoke (ubuntu-latest)` and `smoke (macos-latest)` jobs are informational (`continue-on-error`) and are not required checks: hosted macOS runners can queue for a long time, so they must not block merges. The product runs on macOS; the macOS jobs add real-platform signal when a runner is available.

The `pr-message` job lints the pull request title and body as one commit message (title, blank line, body) with the same rules as `commitlint.config.js`, including the ban on tool signatures and `Co-Authored-By` trailers. It exists because squash merging uses the title and body as the commit message. It runs only on `pull_request` events, uses no secrets and passes the title and body through environment variables.

## Pull requests from forks

The workflows use no repository secrets and request read-only permissions, so they run for pull requests opened from forks. Fork pull requests have a read-only token by design.

## After running the script

- If the required checks do not appear in the settings, push a pull request first so that CI runs, then re-run the script.
