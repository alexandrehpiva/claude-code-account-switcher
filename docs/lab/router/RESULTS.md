# Router lab: results

Convention: **observed** (ran it and read the output), **derived** (read from the code), **not verified**.
Everything ran in a temporary folder with a fictitious account, `claude` 2.1.339, a temporary `HOME` and `CLAUDE_CONFIG_DIR`, a local server on 127.0.0.1, and no real network: any HTTPS the client tried to send out was caught by a local proxy that only noted the destination and refused it.

## How to repeat

`CCA_LAB_CLAUDE_BIN=<binary> node dist/router/lab/probe-headers.js` runs one `claude -p` turn against a local server set as `ANTHROPIC_BASE_URL` and prints what arrived: header names, the authorization scheme and a label of the token (never the value), the `anthropic-beta` list and the shape of the request body. `PROBE_EXTRA_ENV='{"VAR":"1"}'` adds environment variables to the run.

## Observed

1. **The client sends the same request shape to a local base URL.** `POST /v1/messages?beta=true` with `authorization: Bearer <oauth token>`, no `x-api-key`, `anthropic-version`, `anthropic-beta`, `accept-encoding: gzip, deflate, br, zstd` and a streaming body. The router forwards these headers untouched, so nothing in this list needs to be rebuilt.
2. **`_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL=1` changes what the client sends.** Without it, the run sent 10 `anthropic-beta` values and 21 header names; with it, 14 `anthropic-beta` values (adding for example `prompt-caching-scope-2026-01-05`, `tool-provenance-2026-10-26`, `thinking-binding-controls-2026-08-01` and `cache-diagnosis-2026-04-07`) and 26 header names (adding four `x-claude-*` names and `x-client-request-id`). This is why `cca router install` writes the variable next to `ANTHROPIC_BASE_URL`: the router address then behaves like Anthropic itself.
3. **No outbound connection escaped.** In both runs the only external destination attempted was `api.anthropic.com:443` (refused by the local proxy), which is the client's own startup traffic, not the router's.

## Derived

- The router never reads, stores or logs the credential: the authorization header is part of the headers piped upstream (see `src/router/router-server.ts`).

## Not verified

- Behaviour of other Claude Code versions: the flag and header lists change between releases. Repeat the probe after an upgrade.
