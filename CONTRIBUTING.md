# Contributing

Thanks for your interest in Claude Code Account Switcher (`cca`). Issues and pull requests are welcome, including pull requests from forks.

## Setup

Requirements: macOS (the product's runtime target), Node.js 24 or newer (`.nvmrc`), and [pnpm](https://pnpm.io).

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

Commits and pull request titles follow [Conventional Commits](https://www.conventionalcommits.org): `feat(swap): ...`, `fix(meter): ...`, `docs: ...`, `test: ...`, `chore: ...`, `ci: ...`. Titles are at most 100 characters; the body explains why the change is needed. The `commit-msg` hook runs commitlint, and CI checks every commit of a pull request.

## Checks

```sh
pnpm lint            # Biome: lint, formatting and import order
pnpm format          # apply Biome fixes
pnpm typecheck       # strict TypeScript
pnpm test            # unit and integration tests (Vitest)
pnpm test:coverage   # tests with coverage; thresholds are enforced
pnpm build           # compile to dist/
pnpm check           # all of the above
```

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
2. CI runs lint, type check, tests with coverage, build, secret scan, dependency audit and commit lint. Pull requests from first-time contributors need a maintainer to approve the workflow run.
3. A maintainer reviews; address comments with new commits and resolve the conversations.
4. After approval and green checks, a maintainer squash-merges.

## Security

Do not report vulnerabilities in public issues. See [SECURITY.md](SECURITY.md).

## Conduct

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).
