# Hot swap lab: results

Convention: **observed** (ran it and read the output), **derived** (read from the code), **inferred** (hypothesis), **not verified**.
Everything below ran in a temporary folder with fictional accounts, `claude` 2.1.332 (the one on the PATH), a temporary `CLAUDE_CONFIG_DIR` and `HOME`, the credential in `.credentials.json`, no real Keychain and no real network. Nothing touched `~/.claude`, `~/.claude.json`, `~/.claude-accounts` or any `Claude Code-credentials*` item.

## How to repeat

- `pnpm tsx docs/lab/swap/lab-auth-status.ts`: 10 swaps A, B, A... and `claude auth status --json` (a new process) after each one.
- `pnpm tsx docs/lab/swap/lab-live-process.ts`: a live `claude` process (stream-json) against a local server on 127.0.0.1 that only records which fictional account (a label, never the token) arrived in the authorization header. Takes about 1 minute (it waits 35 s).
- `pnpm tsx docs/lab/swap/lab-keychain-name.ts`: runs the binary with a fake `security` on the PATH and checks that the Keychain item name it queries is the one cca writes.
- `docs/lab/swap/dot-credentials-keychain.ts`: lab-only adapter that puts the fictional slot in `<folder>/.credentials.json` (the CLI's file-based fallback).
- Contract test against the real Keychain: **off by default**. It only runs with `CCA_RUN_REAL_KEYCHAIN_CONTRACT=1`, and it uses a `cca-contract-test-<random>` service, never `Claude Code-credentials*`. Turn it on yourself; do not leave it to automation.

The guard (`cca guard check`) runs these scripts against every new Claude Code binary; each one prints a fixed final verdict line (`ALL COHERENT: true`, `SWAP SEEN BY LIVE PROCESS: true`, `KEYCHAIN ITEM NAME: true`) and sets the exit code.

## Observed

1. **`claude auth status` is coherent after each swap.** 10 swaps A, B, A... (5 rounds): every time, the `email`, `orgName` and `subscriptionType` reported by the CLI were those of the incoming account (the plan comes from the credential, the identity from `oauthAccount`). Final state: account A, as at the start. Output read: `ALL COHERENT: true`.
2. **A live process re-reads the swapped credential (file backend).** A single `claude` process (same PID) sent message 1 with account A; the slot was swapped to B; message 2, sent 1 s later, reached the local server with account **B**, and message 3, 35 s later, also with B. There was no 30 s wait with this backend. The same session `.jsonl` file (1 file, 38 lines at the end) kept receiving the lines of all 3 turns: the conversation continued in the same transcript.
3. **The slot's `.claude.json` is not rewritten whole.** Automated tests show that after the swap, the other keys, their order, the indentation, the trailing newline and the 0600 mode stay the same; only `oauthAccount` changes.
4. **Automated tests (`pnpm test`).** 20 swaps A, B, A with the "CLI" refreshing the active account's token between them: no credential lost, each account ends with its own newest token. A fault injected before and after each step (2 to 7): the previous state is restored byte for byte and the lock is released. A vault that also fails during restore: `restore_failed`, and `cca swap --restore <journal>` recovers. A scan for fictional secrets in the journal, state, support files, messages and CLI output: nothing leaks.

## Inferred (not observed)

- **Real Keychain with a 30 s TTL:** with the Keychain backend, the next request may take up to 30 s to see the swap (cache), unlike what was seen with the file backend. It was not measured, because touching the real Keychain is off limits in the lab.
- **The VS Code extension** follows the swap by watching `.claude.json`: derived from the code, not observed.
- **The `-overflow-a/b` overflow format:** the partitioning cca uses (1800-byte chunks in `<service>-overflow-a` and `-b` items) is inferred from the names seen in the binary. A CLI credential larger than one chunk may have another format.
- **`security -i` without a macOS dialog** when writing to an item created by the CLI: inferred.
- **The `mdat` date format** of the `find-generic-password` output (without `-w`): written from memory, tested only with an emulator. If it is not recognized, the recent-write check uses only the `mtime` of `.claude.json`.
- Prompt-cache effect when switching organizations (the first request is more expensive).

## Lab limits

- No real network: the local server answers a minimal message; it does not validate token refresh (fictional tokens with a long validity, so there was never a refresh).
- Only the `claude` on the PATH (2.1.332) was run; the CLI bundled in the VS Code extension was not.
- A CLI process refreshing the credential exactly during the swap was not reproduced.

## Residual risks

1. **Race with a CLI refresh.** The path of the CLI's refresh lock is unknown, so cca uses its own lock (`swap.lock`), refuses if there was a recent write to the slot (default 10 s), writes through a temporary file plus `rename`, and reads back to verify. A window of microseconds still exists between the `.claude.json` check and the `rename` and, in the Keychain, between the backup and the write, in which a CLI refresh could be overwritten. Worst-case effect: the CLI sees the new account's credential; the lost refresh only forces the token to be refreshed again.
2. **Two live holders of one account.** Importing from a folder (for example, one used by an assistant) leaves the credential alive there too. cca warns about it but does not prevent it: use an account in one place at a time.
3. **Stale vault copy.** The active account has only a backup in the vault, which can go stale; it is replaced when the account is returned. If the active account is changed from outside (a login), the copy that was in the vault for the previous account may be stale.
4. **Precision of large numbers** in `.claude.json`: read with `JSON.parse` and rewritten with `JSON.stringify`; integers above 2^53 would lose precision (there are none in the file's known shape).
