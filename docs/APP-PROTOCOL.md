# App protocol

How a graphical app (or any program) drives `cca` as a process. Everything here is a command line with a
machine-readable answer. Nothing in this document is needed to use `cca` in a terminal.

Start with `cca capabilities --json` and look at `features` before relying on a command.

## Conventions

- Every JSON object and every event line has `"version": 1`.
- `--json`: one JSON document on stdout when the command finishes. A failure is the error envelope (below), also on
  stdout, with a non-zero exit code. Nothing machine-readable goes to stderr.
- `--events jsonl` (the **app mode**): one JSON object per line on stdout while the command runs, ending with a
  `result` event (success) or the error envelope (failure). Every line has `event` and `at` (ISO time). The app
  writes answers, one JSON object per line, on the command's standard input. Lines longer than 16 KiB are refused.
- Without either flag a command behaves as it always did, with two exceptions in the terminal, both stricter and
  both exit 2: `--recent-window-ms` now accepts only a whole number of milliseconds, zero or more (a bad value used to
  be taken as it came), and `swap --undo --dry-run` is refused (it used to undo for real).
- Texts in `message`, `summary` and `messages` are English sentences for people. Never parse them: use `code`,
  `event` and the other fields.

### Error envelope

```json
{ "version": 1, "error": { "code": "recent-write", "message": "...", "detail": { "...": "..." } } }
```

One compact line. `detail` is optional (plain values, no secret). The message never carries a token, a password, an
e-mail, a path of a credential or internal text; an unexpected error is `internal` with a fixed message.

### Exit codes

`0` success. `2` the request was wrong or not allowed (`not-confirmed`, `live-required`, `not-interactive`,
`not-authorized`, `invalid-input`, `invalid-value`, `unknown-setting`). `1` everything else. Commands that already
had other exit codes (for example `cca status`) keep them.

### Error codes

A code never changes meaning and is never removed; new ones are added.

| Code                | Meaning                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `recent-write`      | Something wrote the default login a few seconds ago (an open session renewing its token). Retry soon.                                |
| `locked`            | Another swap holds the exclusive lock. Retry soon.                                                                                   |
| `incoherent-slot`   | The default login holds a credential without identity (or the reverse); refused before touching it.                                  |
| `not-confirmed`     | The confirmation did not arrive, was denied, was wrong, repeated or late. Nothing was changed. `detail.reason` says why (see below). |
| `live-required`     | A terminal command on the real login needs `--live`.                                                                                 |
| `not-interactive`   | A terminal command on the real login needs an interactive terminal.                                                                  |
| `unknown-account`   | The account id is not registered.                                                                                                    |
| `account-exists`    | The id is already registered; use `--replace` to sign in again.                                                                      |
| `id-conflict`       | The id's measurement-login name (`<id>-measure`) is used by an account cca did not make; pick another id.                            |
| `same-real-account` | The login is the same real account as another registered one.                                                                        |
| `no-login`          | The account has no stored login.                                                                                                     |
| `active-account`    | The active account of the default login cannot be removed.                                                                           |
| `identity-mismatch` | A login ended on another real account than expected.                                                                                 |
| `state-changed`     | The state changed between the question and the action. Nothing was changed.                                                          |
| `invalid-input`     | Wrong arguments (missing value, combination that does not exist).                                                                    |
| `invalid-value`     | A value is outside what is allowed.                                                                                                  |
| `unknown-setting`   | The setting key does not exist.                                                                                                      |
| `already-exists`    | Something exists and was not overwritten.                                                                                            |
| `not-authorized`    | Unattended swapping is not authorized (`auto.json` missing or off).                                                                  |
| `config-invalid`    | A state file is not valid; `cca` left it untouched.                                                                                  |
| `unsupported`       | This platform or setup cannot do it.                                                                                                 |
| `schedule-failed`   | Installing or removing a scheduler job did not work (`detail.messages`).                                                             |
| `login-failed`      | The browser sign-in failed or could not start. Nothing was stored.                                                                   |
| `login-cancelled`   | The app cancelled the sign-in. Nothing was stored.                                                                                   |
| `login-timeout`     | The sign-in took too long. Nothing was stored.                                                                                       |
| `swap-refused`      | A swap was refused before changing anything, for a reason without its own code.                                                      |
| `swap-failed`       | A swap started and was rolled back, or could not be restored.                                                                        |
| `failed`            | A refusal with a message and no code of its own.                                                                                     |
| `internal`          | Something unexpected.                                                                                                                |

## `cca capabilities [--json]`

```json
{
  "version": 1,
  "cca": "0.5.0",
  "protocol": 1,
  "features": [
    "usage-tokens",
    "error-json",
    "swap-json",
    "app-confirm",
    "account-events",
    "account-manage",
    "settings-json",
    "scheduler-json"
  ]
}
```

`protocol` changes only on a breaking change of this document. A feature is listed only if its commands exist.

| Feature          | Commands                                                                                                                   |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `usage-tokens`   | `usage tokens --json`                                                                                                      |
| `error-json`     | every `--json` / `--events` failure is the envelope                                                                        |
| `swap-json`      | `swap [<id>] [--undo] [--dry-run] --json`                                                                                  |
| `app-confirm`    | the confirmation of the app mode                                                                                           |
| `account-events` | `account add --events jsonl`                                                                                               |
| `account-manage` | `account rename`, `account set-class`, `account remove`, `account add --replace`                                           |
| `settings-json`  | `settings get`, `settings set`, `settings schema`, `auto enable`, `auto disable`, `policy set`                             |
| `scheduler-json` | `--json` on `auto` and `guard` `install-schedule` and `uninstall-schedule`, and on `router install` and `router uninstall` |
| `auto-explain`   | `auto decisions --json`, the new fields of `auto status --json`, `reasonCode` in `swap-log --json`, `auto simulate --with` |
| `week-expiry`    | the setting `weekExpiryEnabled` and the 5-hour step of `harvestWeekHours` and `nearResetWeekHours`                         |
| `auto-modes`     | the settings `autoMode`, `notifyOnly`, `respectManualMinutes`, `balance.*` and `account set-auto-swap`                     |
| `priority`       | `priority start`, `stop`, `extend` and `status`                                                                            |

## The confirmation (app mode)

Commands that change something that matters ask the owner, through the app, before they change it. See
`docs/adr/0001-app-mode-confirmation.md` for what this protects and what it does not.

`cca` prints, and then waits for one answer line on standard input:

```json
{
  "version": 1,
  "event": "confirm-required",
  "at": "...",
  "nonce": "Zr3...",
  "method": "button",
  "action": "swap",
  "summary": "Switch to the account Work B",
  "expiresAt": "...",
  "timeoutSeconds": 120
}
```

- `nonce`: 16 random bytes (base64url), valid for this question only, once.
- `method`: how the owner may agree. Today only `"button"` (a button the owner presses in an app window). The field
  exists so that other methods (Touch ID, Windows Hello) can be added without changing the rest.
- `action`: `swap`, `undo`, `account-add`, `account-replace`, `account-remove`, `auto-swap-enable`, `settings-grant`,
  `priority-start`.
- `summary`: one sentence for the window, in product language. Show it; do not parse it.

The app answers one line:

```json
{ "event": "confirm", "nonce": "Zr3...", "method": "button", "decision": "approve" }
```

`decision` is `approve` or `deny`. On approval `cca` prints `{"event":"confirmed","method":"button"}` and goes on.
Any other outcome is `not-confirmed` with `detail.reason`: `timeout`, `no-answer` (standard input closed), `denied`,
`wrong-nonce`, `expired`, `invalid-answer` (not a confirm line, or a method this version does not accept). Lines the
app sent before the question was printed are read and thrown away (the reader starts with the command and
discards its queue one event-loop turn before the question is printed). What really makes an old line useless is the
nonce: a line that arrives late, from before the question, can only be refused (`wrong-nonce`).
`--confirm-timeout <seconds>` (5 to 600, default 120). After the confirmation `cca` checks again that the state is
what was described, and refuses with `state-changed` if not. Commands that write `auto.json` or the account lists
read them again after the answer and write under a file lock; if `auto.json` is not exactly as it was when the owner
was asked (an `auto disable` or another setting changed meanwhile), nothing is written and the answer is
`state-changed`. The `summary` is never cut: what the owner is asked to allow, including the whole text of a
`wake.prompt`, is what is written (the limit is 2000 characters; hidden and direction-changing characters are removed).

The app mode is `--events jsonl`. It exists only on the commands in this document that say so, and it is never the
default.

## `cca swap`

```
cca swap <id> [--wait <seconds>] [--recent-window-ms <ms>] [--dry-run] [--json | --events jsonl]
cca swap --undo [--json | --events jsonl]   (not with --dry-run: refused as invalid-input, in a terminal too)
```

Result (`--json`, or the `result` field in app mode): `{"version":1,"outcome","from","to","journalId","messages"}`,
plus `dryRun` and `plan` for `--dry-run`. `outcome` is `committed`, `noop`, `rolled_back`, `restore_failed`, `refused` or `restored` (the
same words the journal and the MCP server use). A swap that does not complete is an error envelope (`recent-write`, `locked`,
`incoherent-slot`, `no-login`, `unknown-account`, `swap-refused`, `swap-failed`, ...). `--dry-run` never asks.

- App mode: `confirm-required` (`swap` or `undo`) first; the journal records origin `app`.
- `--json` alone: the terminal rules stay exactly as they are (`--live`, a terminal, the typed word); the question
  goes to stderr. Use `--events jsonl` from an app.
- `--restore` is not offered to apps.
- `--recent-window-ms` is a whole number of milliseconds, zero or more (`invalid-value` otherwise). In the app mode
  it cannot be shorter than the default window (10000): the check that something wrote the default login a moment
  ago cannot be switched off by an app. In a terminal `0` still switches it off, as it always did.
- An undo asks about the last swap it saw and, after the answer, checks that it is still the last one
  (`state-changed` otherwise), also when no question was needed.

## `cca account`

All need `--json` or `--events jsonl`; `add` needs `--events jsonl`.

### `account add <id> --class <work|personal> --label <name> --events jsonl [--replace] [--email <e>] [--sso]`

Adds an account with two browser sign-ins (the stored login, and a measurement login that lets `cca` read its usage
without touching the default login). The app never receives or asks for a password: the person signs in in the
browser. Order of events:

1. `confirm-required` (`account-add`, or `account-replace` with `--replace`).
2. `{"event":"started","id","label","class","replace","steps":["vault-login","measurement-login"]}`
3. `{"event":"browser-url","purpose":"vault"|"measurement","url":"https://..."}`: open this in the browser.
   3b. `cca` only checks that the address is `https`. It does not restrict the host (the real sign-in hosts were not
   confirmed from official documentation), so the app should treat it as untrusted: show the host to the person
   before opening it in the default browser.
4. `{"event":"code-required","purpose":...,"optional":true}`: if the sign-in page shows a code, send
   `{"event":"code","value":"<code>"}` on standard input; `{"event":"cancel"}` cancels. `{"event":"code-received","purpose"}` acknowledges
   it (the code is never printed back).
5. `{"event":"measurement-login","state":"started"}`, then 3 and 4 again with `"purpose":"measurement"`.
6. `{"event":"stored", ...result}` and the `result` event.

On failure: `{"event":"failed","stage":"vault-login|measurement-login|verify|store","code","message"}` and then the
envelope. A failure leaves nothing stored (the vault and the registry are rolled back).

`--email` must look like `name@domain` (no spaces or control characters, not starting with `-`), otherwise
`invalid-value` before anything is asked. `cca` stopped by SIGTERM, SIGINT or SIGHUP during `add` stops the
sign-in (the process and everything it started, with SIGKILL after 3 s), deletes the folders it made, prints the
`login-cancelled` envelope and exits with 143, 130 or 129. SIGKILL cannot be handled: at the start of the next
`add`, `login-*` folders in cca's folder and `measure/*` folders no account points at, older than one hour, are
swept (never a symbolic link). The `<id>-measure` name is reserved for the measurement login of `<id>`.

Result: `{"version":1,"id","label","class","accountHash","measurementId","replaced"}`.

**[not verified live]** How `claude auth login` behaves without a terminal (whether it prints the address, opens the
browser itself, asks for a code on standard input) was not proven; the installed `claude auth login --help` shows
only `--claudeai`, `--console`, `--email`, `--sso`. The login process is behind a port (`LoginSpawner`) and the whole
flow is tested against a simulation. If the real process behaves differently, `browser-url` may never come and the
browser opened by `claude` itself is the only way in; the login still ends when the page finishes, or times out
(`login-timeout`).

### `account rename <id> <label>` / `account set-class <id> <class>`

No confirmation (nothing is lost). Results `{"version":1,"id","label"}` and `{"version":1,"id","class"}`.

### `account remove <id> [--live]`

App mode: `confirm-required` (`account-remove`). Removes the vault item, the registry entries and the measurement
login folders that `cca` itself created (inside its own folder). It never touches the default login, the user's
own folders or anything `cca` does not own, and refuses the active account (`active-account`). The registry and the vault are read again after the confirmation and written under their locks (the vault state
under the swap lock), so an account registered while the owner decided is kept. A measurement folder that is a
symbolic link is never followed. In a terminal on
the real login it needs `--live` and the typed word, as `swap` does. Result:
`{"version":1,"id","removed":{"vault","registry":[ids],"measurementFolder"}}`.

## `cca settings`

```
cca settings schema --json
cca settings get [<key>] --json
cca settings set <key> <value> [--json | --events jsonl]
```

`schema` lists every key: `key`, `group`, `kind` (`boolean`, `number`, `integer`, `enum`, `text`), `description`,
`default`, `min`, `max`, `values`, and `confirmation`: `"none"`, `"required"` or `{"requiredFor":[...values]}`.
`get` gives `{"version":1,"settings":[{key,group,kind,value,default,isDefault[,effective]}]}`; `effective` appears for
`burnExpiring` when `CCA_AUTO_BURN_EXPIRING` forces another value for that process. `set` validates first and
writes only if valid: `{"version":1,"key","value","previous","changed"}`.

Settings that give `cca` more power to act alone need the app mode, so the owner confirms: `autoSwap=true`
(`auto-swap-enable`), `wake.mode=resume` and any `wake.prompt` (`settings-grant`). Without `--events jsonl` they are
refused as `not-confirmed` (`detail.reason` `confirmation-required`). Turning things off needs no confirmation.
`notify.command` is not a setting here, because it runs a program.

Keys: `autoSwap`, `thresholdPercent`, `minMinutesBetweenSwaps`, `preferClass`, `returnMarginPercent`,
`moveToFirstReturn`, `burnExpiring`, `unmeasuredSwapRounds`, the smart-swap numbers of `docs/SMART-SWAP.md`,
`wake.mode`, `wake.prompt`, `wake.maxSessions`, `notify.channel`, `notify.kinds.<swap|refusal|guardPause|alarm>`,
`notify.dialogTimeoutSeconds`. Ask `schema` for the exact list and limits.

### `cca auto enable|disable [--json | --events jsonl]`

`enable` keeps all its options and its terminal behaviour (no confirmation, as before). With `--events jsonl` it
asks (`auto-swap-enable`); with `--json` alone it follows the terminal rule. Results
`{"version":1,"enabled":true,"thresholdPercent"}` and `{"version":1,"enabled":false,"changed"}`.

### `cca policy set --policy <json> [--json | --events jsonl]`

Replaces `policy.json` with the given policy (`isProposal` is ignored). Validated first; invalid input writes
nothing (`invalid-value`). Result `{"version":1,"ok":true,"folderRules":N}`.

## Scheduler commands

`--json` on `auto install-schedule|uninstall-schedule`, `guard install-schedule|uninstall-schedule` and
`router install|uninstall`. Success: `{"version":1,"ok":true,"messages":[...]}`. Failure: the `schedule-failed`
envelope with `detail.messages`. Behaviour and text output are unchanged. These commands have no app mode.

## Audit

In app mode every change that matters is written to `events.jsonl` as an `app.action` event with origin `app` and
the confirmation method (never the nonce, never a secret), and swaps are journaled with origin `app`.

## Explaining the automatic swap (`auto-explain`)

Read-only commands. Nothing here measures, swaps or writes.

### `cca auto decisions [--limit <n>] --json`

The latest `auto.decision` events, newest first (default 20, at most 200). One entry per event; an entry repeated
with the same action and reason is not written again for a while, so the list is a history of changes, not a tick
log.

```json
{
  "version": 1,
  "decisions": [
    {
      "at": "2026-12-15T14:00:03.000Z",
      "action": "swap",
      "reason": "exit-threshold",
      "from": "work-a",
      "to": "work-b",
      "applied": true,
      "unattended": true,
      "origin": "scheduled",
      "worstPercent": 88,
      "message": "...",
      "rejected": [{ "accountId": "work-d", "reason": "low-slack" }]
    }
  ]
}
```

`action` is `keep`, `swap` or `undecided`. `reason` is the stable code of the decision (`exit-threshold`,
`exit-ceiling`, `exit-projected`, `exit-blocked`, `stay-near-reset`, `burn-expiring`, `harvest-expiring`,
`return-preferred`, `no-lighter`, `all-spent`, `min-interval`, `guard-paused`, `active-within-limit`, and the new
`balance-spread`, `manual-swap-respected`, `priority-hold`, `priority-enter`, `priority-return`, `priority-ended`,
`priority-blocked-by-folder`). A code is never renamed or removed. `origin` is absent on events written by older
versions. `message` is an English sentence for people; never parse it.

### `cca auto status --json`, new fields

All optional for a reader; all present when the feature `auto-explain` is listed.

```json
{
  "mode": "default",
  "lastDecision": {
    "at": "...",
    "action": "keep",
    "reason": "burn-expiring",
    "from": "work-a",
    "to": null,
    "message": "...",
    "rejected": []
  },
  "weekExpiry": { "enabled": true, "harvestWeekHours": 15, "nearResetWeekHours": 15 },
  "priority": null,
  "notices": [{ "code": "week-window-migrated", "at": "...", "message": "..." }]
}
```

- `mode`: `default`, `balance`, `notify-only` or `priority`. `priority` wins while a priority is running, then
  `notify-only`, then the base mode.
- `priority`: the same object as `priority status` (`null` when there is none).
- `notices`: things the owner should know. `week-window-migrated` (the one-time change of the week windows from 12 h
  to 15 h) and `week-window-invalid` (a value in `auto.json` that is not allowed and was read as 15 h).

`swap-log --json` entries gain an optional `reasonCode` with the decision code that caused a swap. Entries written
by older versions have none.

### `cca auto simulate --with <key=value> --json`

Repeatable. Runs the simulation with the given settings in memory, as if they were saved (`harvestWeekHours=20`,
`thresholdPercent=80`, `weekExpiryEnabled=false`, `autoMode=balance`). The values are validated like `settings set`
(`invalid-value` otherwise). Nothing is written. The answer is the usual simulation, plus `with`: the values used.

## Week that is about to expire (`week-expiry`)

`weekExpiryEnabled` (boolean, default `true`) turns the use of a week that is about to renew on and off as a
whole: with it off there is no burn of the active account and no harvest of another one. `harvestWeekHours` and
`nearResetWeekHours` are whole hours before the weekly reset, multiples of 5, minimum 5, no maximum, default 15.
`0`, a value below 5 and a value that is not a multiple of 5 are `invalid-value`. In `settings schema` these two
keys carry `"min": 5`, `"max": null` and a new optional `"step": 5`.

A value that is not allowed in `auto.json` (0, 13, text) does not break the monitor: it is read as 15, the file is
not changed, and `auto status` lists the `week-window-invalid` notice. `harvestWeekHours` 0 is read as the switch
off with window 15. On the first run of this version a window saved as exactly 12 becomes 15, once, with the marker
`week-window-15`, the event `config.migrated` and the `week-window-migrated` notice.

## Modes and variants (`auto-modes`)

Stored in `auto-modes.json` (own file, version 1, strict), next to `auto.json`, so an older `cca` keeps working.
Missing file means the defaults below. Everything is changed with `settings set` (app mode: no confirmation, they do
not give `cca` more power, except as noted).

| Key                    | Kind    | Default   | Meaning                                                                                                |
| ---------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `autoMode`             | enum    | `default` | `default` or `balance`. `CCA_AUTO_MODE=balance` in the environment overrides the file (`effective`).   |
| `notifyOnly`           | boolean | `false`   | Decide as always, but send the notice of what would be swapped instead of swapping.                    |
| `respectManualMinutes` | integer | `0`       | After a manual swap, do not undo it for this many minutes, except when the account blocks. `0` is off. |
| `balance.spreadPoints` | number  | `25`      | Pressure difference between the active and the lightest account that moves the slot.                   |
| `balance.floorPercent` | number  | `15`      | Pressure below which the active account is never balanced away.                                        |
| `balance.weekWeight`   | number  | `1.5`     | Weight of the weekly use in the pressure.                                                              |
| `minRunwayMinutes`     | integer | `15`      | A destination that would run out sooner under the current load is passed over (in `auto.json`).        |

`weekExpiryEnabled` and the two windows apply to every mode. Presets such as "Aproveitar ao máximo" or "Cauteloso"
are sets of existing settings an app writes; they never write `weekExpiryEnabled` or the week windows.

`account set-auto-swap <id> on|off --json` marks an account as never chosen as an automatic destination
(`excluded-by-owner` in `rejected`). It stays usable by hand and by priority. `status --json` accounts gain the
optional `excludedFromAuto`. No confirmation.

## Priority (`priority`)

A priority keeps one account in the slot for a limited time, over the normal rule. It needs unattended swapping to
be authorized (`auto enable`); without it `priority start` is `not-authorized`.

```
cca priority start <id> --for <hh:mm> [--stop-at <percent>] [--events jsonl | --json]
cca priority stop [--json | --events jsonl]
cca priority extend --by <hh:mm> [--json | --events jsonl]
cca priority status [--json]
```

- `--for`: duration from now, `hh:mm`, from `00:15` to `72:00`. The end is stored as an absolute instant.
  `--stop-at` (default 100) is the percent of the 5 h window at which the priority lets the account go.
- `start` asks (`confirm-required`, action `priority-start`) in the app mode; with `--json` alone the terminal rule
  applies (`--live` and an interactive terminal). If the account is not the active one it is swapped in at once,
  under the folder policy and the reservations. If another priority runs, `start` replaces it (the summary of the
  confirmation says so).
- `stop` and `extend` need no confirmation. `extend` cannot take the end past 72 h from now.
- A manual swap (`swap`, `swap --undo`, the app's Use button) ends the priority with `manual-swap`. The confirmation
  summary of that swap says so: "... This ends the priority of <label> (<hh:mm> left)".

`priority status --json`:

```json
{
  "version": 1,
  "active": true,
  "priority": {
    "accountId": "work-b",
    "label": "Work B",
    "startedAt": "2026-12-15T14:02:11.000Z",
    "until": "2026-12-15T19:02:11.000Z",
    "remainingSeconds": 13271,
    "stopAtPercent": 100,
    "phase": "holding",
    "phaseSince": "2026-12-15T14:02:15.000Z",
    "waiting": null,
    "relayingTo": null,
    "returnAt": null,
    "origin": "app"
  },
  "lastEnd": { "accountId": "work-b", "at": "...", "reason": "expired" },
  "expiringElsewhere": { "accountId": "work-d", "weekLeftPercent": 40, "resetsAt": "..." }
}
```

`phase`: `holding` (the account is in the slot), `relaying` (its 5 h window is full; the normal rule uses another
account and the priority comes back when the window reopens, `relayingTo` and `returnAt` say where and when),
`waiting` (something prevents it; `waiting.kind` is `folder`, `reserved` or `guard`, with a short `detail`).
`priority` is `null` and `active` is `false` when there is none. `lastEnd.reason` is one of `cancelled`, `expired`,
`week-exhausted`, `login-invalid`, `replaced`, `manual-swap`, `account-removed`. `expiringElsewhere` is `null` or
another account whose week is about to expire with leftover. Events: `priority.started`, `priority.phase`,
`priority.ended` (with the reason).

While a priority runs: the threshold, the near-reset rule, the ceiling, the projection, the minimum interval, the
harvest and the return to the preferred class do not move the account. A blocked 5 h window gives `relaying`; a
blocked or exhausted week (99% or more) ends it (`week-exhausted`); an invalid login ends it (`login-invalid`). The
guard pause, the folder policy and the reservations always win. The priority state is `priority.json`; an invalid
file is ignored.
