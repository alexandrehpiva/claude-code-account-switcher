# ADR 0001: the app mode and its confirmation

Status: accepted.

## Context

A graphical app needs to drive `cca` as a process and to confirm sensitive actions with a button in its own window.
In a terminal, an action on the real login needs `--live` and the owner typing a word, so that an agent running
commands cannot act alone. An app has no terminal to type in.

## Decision

- `--events jsonl` is the **app mode**. It exists only on a closed list of commands (`swap`, `account add`,
  `account rename`, `account set-class`, `account remove`, `settings set`, `auto enable`, `auto disable`,
  `policy set`); a test fails if another command gains the option.
- In the app mode `cca` prints `confirm-required` with a one-time nonce, a `method` and a summary, and acts only on a
  `confirm` answer on standard input with the same nonce, an accepted method and `approve`, before the nonce
  expires (default 120 s). The nonce is compared in constant time, is used once, and lines received earlier are
  thrown away (the nonce, not the discarding, is what makes an old line useless). After the confirmation the state is checked again (`state-changed`).
- `method` is `button` today. The window decides how consent is obtained; `cca` only receives a confirmation bound
  to the request. A later method (Touch ID, Windows Hello) is a new accepted value, with no change to the rest.
- The terminal lock does not change: no `--events`, same flags, same typed word, same messages.
- Hooks, schedulers, the limit hook, the router and `cca mcp` never use the app mode. The MCP server cannot reach the
  confirmation code (a test reads the sources), so an agent that talks MCP has no way to confirm.
- The app mode is not the default of any command; the confirmation is the only thing it adds.
- Every action taken in the app mode is recorded in `events.jsonl` (`app.action`, origin `app`, the method, no
  secret), and swaps are journaled with origin `app`.

## Threat analysis

What the confirmation protects:

- A program that does not speak the protocol cannot make `cca` act: it never sees a question to answer.
- **Replay.** An old approval, or an approval of another question, has another nonce and is refused
  (`wrong-nonce`); an approval after the deadline is refused (`expired`); one nonce answers once; input that arrived
  before the question is discarded.
- **Race.** The confirmation is asked before the lock is taken and the state is checked again after it; if
  something changed, nothing is done (`state-changed`). Files written after a confirmation (`auto.json`, the account
  list, the vault state) are read again and written under a lock, and `auto.json` is written only if it is exactly as it
  was when the owner was asked, so a change made during the wait is never undone with an old copy. Swaps still take the exclusive lock and the recent-write
  guard as always.
- **Scheduled and automatic paths.** Hooks, the scheduler jobs, the router and the guard run `cca` without
  `--events`, so they cannot be confirmed by anyone and keep their own rules.
- **MCP agents.** The MCP tools keep the rules they had (no real-login swap without the owner at a terminal).
- **Secrets.** No event, error, log or journal line carries a token, password, code or nonce. The app never sends or
  receives a password: sign-ins happen in the browser.
- **Bad input.** Unknown methods, malformed or oversized answers are refused (`invalid-answer`).

What it does NOT protect, stated plainly:

- **A malicious program running as the same user that speaks the protocol can confirm.** It can start `cca` with
  `--events jsonl`, read the nonce, and answer `approve`. A button in a window cannot tell whether a person pressed
  it. The owner accepted this risk for the app; it is no weaker than what such a program could already do with
  the user's own files, since it can read and write the same Keychain item and files `cca` manages.
- **An AI agent with a shell is the same case.** If the agent is allowed to run `cca ... --events jsonl` and write
  to its standard input, it can confirm for itself. Do not give an agent that standing. The terminal lock and the
  MCP rules keep protecting against an agent that uses them; the app mode does not.
- The text shown is the text written: the summary of `auto enable` and of the settings that grant power lists the limit,
  the wake mode and the whole prompt, and the audit log keeps only the length and a hash of a free text.
- The window can be tricked into showing a harmless sentence for a harmful action; the `summary` is built by `cca`
  from the request, and the `action` code is stable, but the app decides what to show.
- Consent is only as strong as the method: a button is the weakest; a later method bound to the person (Touch ID)
  is why `method` exists.
- `cca auto enable` without `--events` is unchanged and needs no confirmation (as before): anyone who can run `cca`
  can already do what the app mode would ask about. The app mode adds a confirmation where the app uses it; it does
  not remove any path that existed.
- The live behaviour of `claude auth login` without a terminal was not verified (see `docs/APP-PROTOCOL.md`).

## Consequences

The app can confirm with a button and the terminal keeps its stronger lock. The security reviewer should check the
files `src/app/confirmation.ts`, `src/app/session.ts`, `src/app/swap-app.ts`, `src/app/account-app.ts` and
`src/app/settings.ts`, and the isolation tests in `tests/app-isolation.test.ts`.
