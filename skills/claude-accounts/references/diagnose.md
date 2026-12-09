# Diagnosing a guard pause or a break after a version change

## Why this reference exists

An agent tends to "resume right away" (`guard resume`) or to edit the mark that failed so the check passes. That silences the alarm without solving the change. Understand what changed first; only then touch anything.

## Steps

1. `cca guard status` and `cca guard status --json`: the version, the reason (`mark-missing`, `lab-failed`, `unreadable`, `incoherent-slot`), the diagnostic, and which versions already passed.
2. By reason:
   - **mark-missing**: the diagnostic lists the marks from `src/guard/constants.ts` that are gone and why they matter. Re-read the new binary to find what they became (renamed, moved, assembled at run time). Look for a similar line: `strings <binary> | grep -F <fragment>` or `grep -a -o -E '.{80}<fragment>.{80}' <binary>`. The binary is hundreds of megabytes: never load it whole; use the block reader in `src/guard/mark-scanner.ts`.
   - **lab-failed**: run the lab that failed with the new binary: `CCA_LAB_CLAUDE_BIN=<binary> pnpm tsx docs/lab/swap/lab-auth-status.ts` (and `lab-live-process.ts`, about a minute, and `lab-keychain-name.ts`). The output shows the round that became incoherent or which account the local server saw.
   - **incoherent-slot**: an unattended swap was refused because the default login has a credential without an identity, or the opposite. Look at `events.jsonl` and `cca swap-log`; compare the item name with what the binary assembles (invariant 2 and row 2 of `claude-internals.md`).
3. **Re-read the binary** with a static analysis tool when `strings` is not enough: Claude Code's JavaScript is embedded as text in the executable (native decompilation is disproportionate). Ask for a static analysis of the fragment, with evidence for each statement, and record what you found with its level (observed, derived, inferred) in `claude-internals.md`.
4. Fix `cca` (a new mark, the item format, the rewrite) without removing a feature. `pnpm check` green.
5. Prove it against the new binary: `pnpm build` and `cca guard check --force` (marks and labs). Only then `cca guard resume`.

## Do not

- Swap a real account, read the real Keychain or the real `~/.claude.json` "to see how it looks".
- Loosen a mark or a lab verdict so the check passes.
- Run `guard resume` with a failing last check (the command refuses on purpose).
