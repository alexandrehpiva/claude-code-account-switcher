# It breaks on this machine: fix it, then offer the fix

Use this when the failure is in the tool (a platform detail, a Claude Code change the guard did not cover, a missing option), not in the human's setup. First rule out the setup with [`diagnose.md`](diagnose.md) and [`platform.md`](platform.md).

1. **Tell the human** what broke, with the command and the error text (scrubbed of secrets and personal data), and that you propose fixing it in a fork.
2. **Fork** the public repository under the human's account (`gh repo fork alexandrehpiva/claude-code-account-switcher --clone=false`, only after they agree). Creating a fork publishes nothing of theirs.
3. **Install from the fork**: `CCA_REPO_URL=<fork url> sh scripts/install.sh`, or `git remote set-url origin <fork url>` in the existing checkout and `cca update config --repository <fork url>`. From then on `cca update check` follows the fork.
4. **Fix with tests**, on a branch: read `CONTRIBUTING.md` and `docs/SPEC.md`; write the failing test first (Given-When-Then, temporary `CCA_HOME`, file keychain, fictional ids); change the least code that makes it pass; additive only, nothing removed, no behaviour change for the platforms that already work.
5. **Verify**: `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm smoke` when the change touches install, packaging or schedules. Then `pnpm build` and check the real symptom is gone with a read-only command. Never `--live`, never a real swap to prove it.
6. **Offer a pull request** to `develop` of the upstream repository **only with the human's explicit yes**. The branch and the description carry no secret, token, email, account id of the human, path of their machine or client name; Conventional Commits in English; no force-push to anything the human did not create.
7. **When it is merged upstream**, switch back: `cca update config --clear-repository`, point `origin` at the upstream URL, `git fetch --tags`, `cca update check`, and `cca update apply` once a release tag contains the fix.

If the human says no at any step, stop and leave the fork or the branch as it is; do not push, open or merge anything.
