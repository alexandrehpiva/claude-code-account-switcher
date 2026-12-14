# Contributing

Thanks for your interest in Claude Code Account Switcher (`cca`). Issues and pull requests are welcome, including pull requests from forks.

## Setup

Requirements: macOS or Linux (including WSL2), Node.js 24 or newer (`.nvmrc`), and [pnpm](https://pnpm.io).

```sh
git clone <your-fork-url>
cd claude-code-account-switcher
pnpm install
```

`pnpm install` also installs the Git hooks (lefthook). Never run `cca` against your real accounts or Keychain while developing. Tests use temporary directories and a file keychain backend (`CCA_KEYCHAIN_BACKEND=file`).

## Branch model

- `main` holds released, stable code.
- `develop` is the integration branch. Open pull requests against `develop`.
- Work on a topic branch in your fork or in the repository, named like `feat/short-name` or `fix/short-name`.
- Both `main` and `develop` are protected: changes arrive through pull requests with passing checks and one approving review. Pull requests are squash-merged.

## Commits

Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org): `feat(swap): ...`, `fix(meter): ...`, `docs: ...`, `test: ...`, `chore: ...`, `ci: ...`. Titles are at most 100 characters; the body explains why the change is needed. The `commit-msg` hook runs commitlint, and CI checks every commit of a pull request. Because pull requests are squash-merged, the title and body become the commit message, so the `pr-message` CI job lints them with the same rules (no tool signature, no `Co-Authored-By` trailer).

## Checks

```sh
pnpm lint            # Biome: lint, formatting and import order
pnpm format          # apply Biome fixes
pnpm typecheck       # strict TypeScript
pnpm test            # unit and integration tests (Vitest)
pnpm test:coverage   # tests with coverage; thresholds are enforced
pnpm build           # compile to dist/
pnpm check           # all of the above
pnpm smoke           # smoke test of the built package, in full isolation
```

Platform code takes the platform as a parameter. Test both paths on whichever system you have: pass `platform: "linux"` or `platform: "macos"` explicitly, and never call the real `launchctl` or `systemctl`.

`pnpm smoke` (`scripts/smoke-test.sh`) builds the package, runs `npm pack`, installs the tarball in a temporary prefix and runs the installed `cca` with `HOME`, `CCA_HOME` and `CCA_USER_HOME` inside a temporary folder, `CCA_KEYCHAIN_BACKEND=file` and a `PATH` with no real `claude` or `wa`. It walks the whole command tree (`--help`), registers fictitious accounts, runs `status` and every `auto simulate` scenario, enables auto-swap, and then swaps an account at 95% while a background process keeps rewriting the default login, and fires ten simultaneous runs to check that exactly one swap commits. It never runs a schedule command and compares a read-only listing of your real `~/.claude-accounts` before and after. It needs network access to install the two runtime dependencies. Stop any scheduled `cca` job of your own while it runs (the real-state check would see its writes). `SMOKE_KEEP=1` keeps the temporary folder and `SMOKE_OUT_DIR=<dir>` chooses where the captured outputs go; `scripts/command-tree.sh <cli> [help-dir]` prints a CLI's recursive command tree from `--help` alone.

The Git hooks run Biome and the type check before each commit and the tests before each push. Do not bypass them with `--no-verify`.

## Tests

Every behaviour change needs tests. Follow the style of the existing suite (Given-When-Then structure, temporary directories, injected fakes at the boundaries). Do not weaken or delete an assertion to make a change pass. Coverage thresholds live in `vitest.config.ts` and only go up.

## Code style

- TypeScript with strict settings; formatting and lint rules come from `biome.json`.
- Code identifiers, comments, documentation and CLI messages are in English.
- No secrets or personal data in code, tests, fixtures, logs or commit messages. Use obviously fictional values such as `work-a`, `user@example.com`.
- Do not interpret natural language with regular expressions or word lists.
- Suppressions (`biome-ignore`, `@ts-expect-error`) need a written reason on the same line.

## Review process

1. Open the pull request against `develop` and fill in the template.
2. CI runs lint, type check, tests with coverage, build, secret scan, dependency audit, commit lint and a lint of the pull request title and body (`pr-message`). The macOS test job and the `pnpm smoke` jobs (Linux and macOS) are informational and not required, because hosted macOS runners can queue for a long time. Pull requests from first-time contributors need a maintainer to approve the workflow run.
3. A maintainer reviews; address comments with new commits and resolve the conversations.
4. After approval and green checks, a maintainer squash-merges.

## Security

Do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## Conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
