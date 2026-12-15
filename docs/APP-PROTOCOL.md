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
| `invalid-input`     | Wrong arguments (missing value, combination that does not exist, a `--with` pair that is not `key=value`).                           |
| `invalid-value`     | A value is outside what is allowed.                                                                                                  |
| `unknown-setting`   | The setting key does not exist.                                                                                                      |
| `already-exists`    | Something exists and was not overwritten.                                                                                            |
| `not-authorized`    | Unattended swapping is not authorized (`auto.json` missing or off); also `priority start` without it.                                |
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
  "cca": "0.7.0",
  "protocol": 1,
  "features": [
    "usage-tokens",
    "error-json",
    "swap-json",
    "app-confirm",
    "account-events",
    "account-manage",
    "settings-json",
    "scheduler-json",
    "auto-explain",
    "week-expiry",
    "auto-modes",
    "priority",
    "auto-default-on"
  ]
}
```

`protocol` changes only on a breaking change of this document. A feature is listed only if its commands exist.

| Feature                  | Commands                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `usage-tokens`           | `usage tokens --json`                                                                                                                                               |
| `error-json`             | every `--json` / `--events` failure is the envelope                                                                                                                 |
| `swap-json`              | `swap [<id>] [--undo] [--dry-run] --json`                                                                                                                           |
| `app-confirm`            | the confirmation of the app mode                                                                                                                                    |
| `account-events`         | `account add --events jsonl`                                                                                                                                        |
| `account-manage`         | `account rename`, `account set-class`, `account remove`, `account add --replace`                                                                                    |
| `settings-json`          | `settings get`, `settings set`, `settings schema`, `auto enable`, `auto disable`, `policy set`                                                                      |
| `scheduler-json`         | `--json` on `auto` and `guard` `install-schedule` and `uninstall-schedule`, and on `router install` and `router uninstall`                                          |
| `auto-explain`           | `auto decisions --json`, the new fields of `auto status --json`, `reasonCode` in `swap-log --json`, `auto simulate --with`                                          |
| `week-expiry`            | the setting `weekExpiryEnabled`, the 5-hour step of `harvestWeekHours` and `nearResetWeekHours` (`step` in the schema), `auto config`                               |
| `auto-modes`             | the settings `autoMode`, `notifyOnly`, `respectManualMinutes`, `balance.*`, `account set-auto-swap`, `excludedFromAuto` in `status`, the `mode` of `auto status`    |
| `priority`               | `priority start`, `priority stop`, `priority extend` and `priority status`                                                                                          |
| `auto-default-on`        | automatic swap is on when there is no `auto.json`; `auto disable` writes the file; the notice `auto-default-on`; `autoSwap` defaults to `true` in `settings schema` |
| `notify-config`          | the setting `notify.command`, `notify status --json` and `notify test --json` (see "Notification settings")                                                         |
| `effective-slack-status` | `usage.effectiveSlack` in the accounts of `status --json` (see "Effective headroom in status")                                                                      |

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
  `priority-start`, `notify-command`.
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

The app mode is `--events jsonl`. It exists only on this closed list of commands, and it is never the default:
`swap`, `account add|rename|set-class|set-auto-swap|remove`, `settings set`, `auto enable|disable`, `policy set`
and `priority start|stop|extend`. Of these, only the ones with an `action` above ask a question; `account rename`,
`account set-class`, `account set-auto-swap`, `priority stop` and `priority extend` only print their `result`, because
they lose nothing or only narrow what `cca` does alone.

A manual swap that would end a priority says so in its `summary`: the sentence of `swap` or `undo` is followed by
"This ends the priority of Work B (02:14 left)." (the account label and the time left as `hh:mm`).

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

`schema` lists every key: `key`, `group`, `kind` (`boolean`, `number`, `integer`, `enum`, `text`, `command`), `description`,
`default`, `min`, `max`, `values`, and `confirmation`: `"none"`, `"required"`, `{"requiredFor":[...values]}` or
`{"requiredUnless":[null]}` (every value needs it except clearing).
`get` gives `{"version":1,"settings":[{key,group,kind,value,default,isDefault[,effective]}]}`; `effective` appears for
`burnExpiring` when `CCA_AUTO_BURN_EXPIRING` forces another value for that process. `set` validates first and
writes only if valid: `{"version":1,"key","value","previous","changed"}`.

`autoSwap` defaults to `true` (feature `auto-default-on`; see "Automatic swap on by default"): with no `auto.json`,
`get` shows `value` `true` and `isDefault` `true`, and the schema lists `"default": true`. An app that shows the default
from the schema shows it as on.

Settings that give `cca` more power to act alone need the app mode, so the owner confirms: `autoSwap=true`
(`auto-swap-enable`), `wake.mode=resume` and any `wake.prompt` (`settings-grant`). Without `--events jsonl` they are
refused as `not-confirmed` (`detail.reason` `confirmation-required`). Turning things off needs no confirmation.
`notify.command` is a setting of its own kind, because it runs a program; see "Notification settings".

Keys: `autoSwap`, `thresholdPercent`, `minMinutesBetweenSwaps`, `preferClass`, `returnMarginPercent`,
`moveToFirstReturn`, `burnExpiring`, `unmeasuredSwapRounds`, the smart-swap numbers of `docs/SMART-SWAP.md`,
`wake.mode`, `wake.prompt`, `wake.maxSessions`, `notify.command`, `notify.channel`,
`notify.kinds.<swap|refusal|guardPause|alarm>`, `notify.dialogTimeoutSeconds`. Ask `schema` for the exact list and limits.

### `cca auto enable|disable [--json | --events jsonl]`

`enable` keeps all its options and its terminal behaviour (no confirmation, as before). With `--events jsonl` it
asks (`auto-swap-enable`); with `--json` alone it follows the terminal rule. Results
`{"version":1,"enabled":true,"thresholdPercent"}` and `{"version":1,"enabled":false,"changed"}`. With the feature
`auto-default-on`, `disable` on a missing `auto.json` writes the file (off) and answers `changed` `true`; on a file that
is already off it writes nothing and answers `changed` `false`.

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

The latest `auto.decision` events, newest first (default 20, 1 to 200; anything else is `invalid-value`). One entry per
event; an entry repeated with the same action and reason is not written again for a while, so the list is a history of
changes, not a tick log.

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

`action` is `keep`, `swap` or `undecided`. A run that found swapping paused by the guard writes the action `paused`
(reason `guard-paused`); the list shows it as `keep`. The repair of a vault copy is written with the action `heal`;
it is not a decision about the slot and the list leaves it out. `applied` is `true` only for a swap that was
requested; it is `false` for a keep and for a swap that was only announced (notify-only). `origin` is absent on events written by
older versions. `worstPercent` is absent when it was not measured. `message` is an English sentence for people; never
parse it.

`reason` is the stable code of the decision. A code is never renamed or removed.

| Reason                       | Action | Meaning                                                                                           |
| ---------------------------- | ------ | ------------------------------------------------------------------------------------------------- |
| `active-within-limit`        | keep   | The active account is below its limit.                                                            |
| `stay-near-reset`            | keep   | Above the threshold, but the window that holds it resets soon.                                    |
| `burn-expiring`              | keep   | The week of the active account is about to renew with leftover: it is spent to the end.           |
| `no-lighter`                 | keep   | Above the threshold and no other account is lighter.                                              |
| `min-interval`               | keep   | A swap is due but the minimum time between swaps has not passed.                                  |
| `manual-swap-respected`      | keep   | The owner swapped by hand a moment ago (`respectManualMinutes`); a move that can wait is held.    |
| `guard-paused`               | keep   | The guard has swapping paused.                                                                    |
| `all-spent`                  | swap   | Every account is spent; the slot goes to the one that returns first.                              |
| `exit-threshold`             | swap   | The worst window reached the threshold.                                                           |
| `exit-ceiling`               | swap   | A window is at or above the absolute ceiling.                                                     |
| `exit-projected`             | swap   | At the recent pace the account overflows before the next check.                                   |
| `exit-blocked`               | swap   | The active account is blocked by a usage limit.                                                   |
| `harvest-expiring`           | swap   | Another account has leftover in a week that renews soon.                                          |
| `return-preferred`           | swap   | Back to an account of the preferred class.                                                        |
| `balance-spread`             | swap   | Balance mode: the active account is clearly heavier than the lightest one.                        |
| `priority-hold`              | keep   | A priority keeps its account in the slot.                                                         |
| `priority-enter`             | swap   | A priority takes the slot.                                                                        |
| `priority-return`            | swap   | The 5 h window of the priority account reopened and the slot goes back to it.                     |
| `priority-ended`             | any    | The priority ended in this evaluation and the normal rule decided from the slot.                  |
| `priority-blocked-by-folder` | keep   | The folder policy does not accept the priority account for an open folder, so the priority waits. |

Other codes of the same field are `no-active-account`, `active-not-measured`, `exit-unmeasured`, `active-reserved`,
`no-candidate` and `harvest-return`. In `rejected`, each entry says why an account was not chosen: `not-in-vault`,
`excluded-by-owner`, `identity-mismatch`, `same-real-account`, `folders-unknown`, `folder-policy`, `reserved`,
`not-measured`, `blocked` (or `blocked-until <ISO time>`), `vault-obsolete`, `below-min-slack`,
`five-hour-window-above-threshold`, `week-window-above-threshold`, `projected-short-runway` and `lower-ranked`.

### `cca auto status --json`, new fields

Present when the feature `auto-explain` is listed. The older fields (`lastTickAt`, `sinceTickSeconds`,
`silentLimitSeconds`, `silent`, `nextCheckAt`, `lastMeasuredAt`) are unchanged; `nextCheckAt` is when the next
evaluation is due.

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
  `notify-only`, then the base mode (`autoMode`, or `balance` when `CCA_AUTO_MODE=balance` is set for the process that
  answers).
- `lastDecision`: the newest entry of `auto decisions` without `applied`, `unattended`, `origin` and `worstPercent`;
  `null` when there is none.
- `weekExpiry`: what the monitor acts on. `enabled` is `false` when the switch is off or when a saved
  `harvestWeekHours` of `0` is read as off. The two windows are shown after the rule below: a saved value that is not
  allowed reads as 15.
- `priority`: the same object as `priority status`; `null` when there is none.
- `notices`: things the owner should know. `week-window-migrated` (the one-time change of the week windows from 12 h to
  15 h, with the text that was also sent as a notification) and `week-window-invalid` (a value in `auto.json` that is
  not allowed and is read as 15 h; it has a `field`, `harvestWeekHours` or `nearResetWeekHours`). The notice of an
  invalid value is built from the file every time, so it stays until the value is saved again.
  Two more notices say that a settings file exists but cannot be used (broken, a field this version does not know, a
  newer version): `modes-file-invalid` (`auto-modes.json`; also in `auto config --json`) and `priority-file-invalid`
  (`priority.json`; `auto status` only). The file is ignored and the default rules decide, exactly as before; nothing is
  changed or deleted by the notice. Like the invalid week window, each is built from the file every time and stays
  until the file is fixed. Without `--json`, `auto status` and `auto config` print each one as a `Warning:` line.

`swap-log --json` entries gain an optional `reasonCode` with the decision code that caused an automatic swap
(including `priority-enter` and `priority-return`). Entries written by older versions, and swaps made by hand, have
none.

The `accounts` of `status --json` gain `excludedFromAuto` (see "Modes and variants").

### Effective headroom in `status --json` (`effective-slack-status`)

Every account of `status --json` has `usage.effectiveSlack`: how much the account can still spend before the automatic
swap would leave it. It is the same number the swap ranks destinations by (`slackPercent` and `effectivePoints` in
`auto simulate`), computed with the `auto.json` settings and the week cost learned for that account, so a screen shows
what the swap uses instead of rebuilding it.

```json
"effectiveSlack": { "percent": 1, "points": 6.7, "bottleneck": "week" }
```

- `percent`: what is left, in the percentage of the window that binds (0 to 100). A blocked account, or one with a
  window at 100%, is `0`.
- `points`: the same headroom in 5 h points (the unit the ranking compares).
- `bottleneck`: `five-hour` or `week`, the window that stops the account first.
- `null` when the account has no measurement (never a number in its place). Older `cca` versions omit the field; an
  app falls back to `100 - max(5 h used, week used)` and says so.

The aggregate over accounts is not part of the protocol: the swap compares accounts, it does not add them up.

### `cca auto simulate --with <key=value> --json`

Repeatable. Runs the simulation with the given settings in memory, as if they were saved (`harvestWeekHours=20`,
`thresholdPercent=80`, `weekExpiryEnabled=false`, `autoMode=balance`). The keys are the ones of `settings schema`. A
pair without `=` or with an empty key is `invalid-input`; a key that does not exist is `unknown-setting`; a value that
settings set would refuse is `invalid-value`. A key given twice keeps the last value. Nothing is written. The answer is
the usual simulation, plus `with` (key to the value used) only when `--with` was given; without it the answer has no
`with` field.

## Automatic swap on by default (`auto-default-on`)

Present when the feature `auto-default-on` is listed. The automatic swap (the unattended swap, with `enabled` and
`unattended`) is on when there is no `auto.json`. Nothing is written for that: the default lives in `cca`.

| Situation                          | What `cca` does                                                                                                       |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| No `auto.json`                     | Automatic swap is on. `auto config --json` shows `enabled` and `unattended` `true`, `authorizedBy` `"default"`.       |
| `auto.json` with `enabled` `true`  | On, as the file says. Never rewritten by this feature.                                                                |
| `auto.json` with `enabled` `false` | Off, as the file says. Never switched on by this feature, whatever `authorizedBy` holds (including `null`).           |
| `auto disable` with no file        | Writes `auto.json` with `enabled` and `unattended` `false` and `authorizedBy` `null`, everything else at the default. |
| `auto enable` after that           | On again; `authorizedBy` is `"the user, via cca auto enable"` unless `--authorized-by` says otherwise.                |

The guard pause still wins over everything: while paused, nothing is swapped, on or off.

`authorizedBy` `"default"` is what a file holds when it was first created from the default by a command that writes it
(`settings set`, `auto config --burn-expiring`, the `cca_setting` tool). `settings set autoSwap false` on a missing file
writes it off with `authorizedBy` `null`. Writing `autoSwap` `true` keeps the confirmation of the app mode.

The notice `auto-default-on` is in `notices` of `auto status --json` and `auto config --json` (and a `Warning:` line in
the text output) while there is no `auto.json`:

```json
{
  "code": "auto-default-on",
  "at": "...",
  "message": "Automatic swap is on by default. cca swaps accounts by itself when the one in use nears its limit. To turn it off: cca auto disable."
}
```

It is built from the files every time, so it needs nothing written, and it is gone as soon as a file exists (written by
any command). The first run of the monitor that acts on the default (a scheduled run, the limit hook or a client with
`--apply`, with no `auto.json`) also tells the owner once, as a notification with the same text: it writes the marker
`auto-default-on` in `auto-modes.json` first, then the event `config.default-on` (`reason` `auto-default-on`), then sends
the notification. The marker keeps it from repeating, and a notification that fails is not retried and never stops the
run. Commands that only read never announce anything.

An older `cca` knows none of this: with no `auto.json` it swaps nothing, and the file `auto disable` writes has exactly
the fields an older `cca` accepts.

## Week that is about to expire (`week-expiry`)

`weekExpiryEnabled` (boolean, default `true`) turns the use of a week that is about to renew on and off as a whole: with
it off there is no burn of the active account and no harvest of another one, and the accounts are ordered the common
way. It is stored in `auto-modes.json` and it gives `cca` no power, so changing it needs no confirmation. It applies in
every mode. `harvestWeekHours` and `nearResetWeekHours` are whole hours before the weekly reset, multiples of 5,
minimum 5, no maximum, default 15 (it was 12). `0`, a value below 5 and a value that is not a multiple of 5 are
`invalid-value`, from `settings set`, `auto enable` and `auto config`. In `settings schema` these two keys carry
`"min": 5`, `"max": null` and an optional `"step": 5`. The step is a property of the schema, so an app can build a
field that moves in steps of 5.

A value that is not allowed in `auto.json` (0, 13, text) does not break the monitor: it is read as 15, the file is not
changed, and `auto status` and `auto config` list the `week-window-invalid` notice. A `harvestWeekHours` of 0, which
used to mean "never", is read as the switch off with a window of 15. `auto config --json` shows the file as saved,
plus `weekExpiryEnabled` and the `notices`.

On the first run of the monitor of this version a window saved as exactly 12 becomes 15, field by field, once: under
the lock of `auto.json`, with the marker `week-window-15` in `auto-modes.json`, the event `config.migrated` and the
`week-window-migrated` notice (also sent as a notification). A field saved as 10 or 20 is kept. Without a usable
`auto.json` nothing is done and no marker is written, so a file that appears later is still migrated. A command that
only reads never migrates.

## Modes and variants (`auto-modes`)

Stored in `auto-modes.json` (own file, version 1, strict), next to `auto.json`, so an older `cca` keeps working. A
missing file means the defaults below. A file that exists but cannot be used (broken, another version) is read as the
defaults, and `cca` never replaces it. Everything is changed with `settings set`, with no confirmation, because none of
it gives `cca` more power.

| Key                    | Kind    | Default   | Meaning                                                                                                |
| ---------------------- | ------- | --------- | ------------------------------------------------------------------------------------------------------ |
| `autoMode`             | enum    | `default` | `default` or `balance`. `CCA_AUTO_MODE=balance` in the environment overrides the file (`effective`).   |
| `notifyOnly`           | boolean | `false`   | Decide as always, but send the notice of what would be swapped instead of swapping.                    |
| `respectManualMinutes` | integer | `0`       | After a manual swap, do not undo it for this many minutes, except when the account blocks. `0` is off. |
| `balance.spreadPoints` | number  | `25`      | Pressure difference, greater than 0, between the active and the lightest account that moves the slot.  |
| `balance.floorPercent` | number  | `15`      | Pressure below which the active account is never balanced away (0 to 100).                             |
| `balance.weekWeight`   | number  | `1.5`     | Weight of the weekly use in the pressure, greater than 0.                                              |
| `weekExpiryEnabled`    | boolean | `true`    | See above.                                                                                             |

`minRunwayMinutes` (integer, 0 or more, default 15, group `smart-swap`) is a field of `auto.json` that `settings`
now lists: a destination that would run out sooner under the current load is passed over.

`settings get` gives `effective` for `autoMode` when `CCA_AUTO_MODE=balance` forces another value than the saved one
for the process that answers; any other value of the variable, an empty one or none changes nothing. The balance
parameters are used only in balance mode. The maximum pressure and the interval between swaps (`minMinutesBetweenSwaps`
of `auto.json`) are fixed to the calibrated ones.

`notifyOnly`: the decision is made and recorded (`applied` is `false`), and the owner gets one notice with where the
slot would go and why. The same decision is not announced again while it is still the newest one. A guard pause keeps
its own behaviour. Swaps the owner asks for (`swap`, `priority start`) are not held. A preset an app offers (a cautious
one, one that uses the week to the end) is a set of existing settings the app writes; it never writes
`weekExpiryEnabled` or the week windows.

`respectManualMinutes`: a swap counts as the owner's when its journal origin is `manual-swap` (the terminal) or `app`
(the app's window); the newest committed swap must be one of those, so a later automatic swap ends the protection. For
that many minutes these moves are held and reported as `manual-swap-respected` (reason of a `keep`): the exit by
threshold or by an early projection, the return to the preferred class, the harvest and its return, and the balance
move. These are never held: a blocked account, the absolute ceiling, a projection that overflows or is about to run
out, and a limit just reported.

`account set-auto-swap <id> on|off [--json | --events jsonl]` (app mode without a question) marks an account as never chosen as an automatic
destination. Result `{"version":1,"id","autoSwap"}` (`false` = excluded). The id must be in the registry
(`unknown-account` otherwise) and the value must be `on` or `off` (`invalid-value`). The account is listed in
`rejected` with `excluded-by-owner`. It stays usable by hand and by a priority, and the MCP tool `cca_swap` refuses it
when an agent names it. `status --json` accounts always carry `excludedFromAuto`, a
boolean (`false` when the list is empty or the file is missing). The registry is not changed: the list lives in
`auto-modes.json`. No confirmation, because it only narrows what `cca` may do alone.

## Priority (`priority`)

A priority keeps one account in the slot for a limited time, over the normal rule. It needs unattended swapping to be
authorized (`auto enable`); without it `priority start` is `not-authorized` and nothing is done.

```
cca priority start <id> --for <hh:mm> [--stop-at <percent>] [--events jsonl | --json]
cca priority stop [--json | --events jsonl]
cca priority extend --by <hh:mm> [--json | --events jsonl]
cca priority status [--json]
```

- `--for`: duration from now, `hh:mm`, from `00:15` to `72:00`; anything else is `invalid-value`. The end is stored as
  an absolute instant, so the time zone, summer time and a sleeping computer do not move it. `--stop-at` (1 to 100,
  default 100) is the percent of the 5 h window at which the priority lets the account go.
- `start` checks, in this order, the arguments, the authorization, the account (`unknown-account`, `no-login`,
  `identity-mismatch`) and what would stop it from entering the slot (the guard pause, the folder policy, a
  reservation). An obstacle does not refuse: the priority is recorded as `waiting` and the confirmation says so. In
  the app mode it asks (`confirm-required`, action `priority-start`); the summary says when it starts and ends, that
  the usual limit does not apply to the account, that a full 5 h window makes the normal rule use another account and
  that the priority comes back, and that it ends at the deadline or earlier if the week runs out or the login stops
  working. If another priority runs, the summary says it will be replaced and how long it had left. With `--json` alone
  the terminal rule applies (`--live` and an interactive terminal) when a swap is needed. If the account is not in the
  slot and nothing stops it, it is swapped in at once, with the journal origin `app` or `manual-swap`; the priority is recorded only
  after that swap succeeded. Another failure (`recent-write`, `locked`, ...) leaves nothing recorded.
- `stop` ends the priority with `cancelled`, without a confirmation and without swapping back. With nothing running it
  is not an error: `ended` is `null`.
- `extend` moves the end later by `--by` (more than `00:00`) with no confirmation, and never past 72 h from now
  (`invalid-value`). With no priority, or one that already reached its end, it is `failed`.
- A manual swap (`swap`, `swap --undo`, the app's Use button) to another account ends the priority with `manual-swap`
  and says so in its confirmation summary, as a last sentence: "This ends the priority of <label> (<hh:mm> left)." A
  swap to the priority's own account does not end it. A swap an agent asks for through MCP does not end it either.

Results (`--json`, or the `result` event). All three have the fields of `priority status`; `start` and `stop` add one
field:

```json
{
  "version": 1,
  "active": true,
  "priority": { "...": "..." },
  "lastEnd": null,
  "expiringElsewhere": null,
  "replaced": null,
  "swap": { "outcome": "committed", "from": "work-a", "to": "work-b", "journalId": "..." }
}
```

`start`: `replaced` is the account of the priority this one replaced, or `null`; `swap` is the swap that took the
account into the slot, or `null` when it was already there or the priority waits. `stop`: `ended` is
`{"accountId","reason":"cancelled"}`, or `null` when nothing was running. `extend`: the status alone. In the app
mode `start` prints `confirm-required`, `confirmed` and the `result`; `stop` and `extend` print only the `result`.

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

`phase`: `holding` (the account is in the slot), `relaying` (its 5 h window is full: the normal rule uses another
account and the priority comes back when the window reopens; `relayingTo` is the account in the slot meanwhile and
`returnAt` when the window reopens, when known), `waiting` (something prevents it from taking the slot; `waiting.kind`
is `folder`, `reserved` or `guard`, with a short `detail`). `phaseSince` is when the phase began. `origin` is the
journal origin of the start (`app` or `manual-swap`). `priority` is `null` and `active` is `false` when there is none,
and then `expiringElsewhere` is `null` too. When the deadline has passed and no run has ended the priority yet, `active` is
`false`, `expired` is `true` (the field is only there then), `priority` still holds the entry with `remainingSeconds` `0`,
`expiringElsewhere` is `null` and the `mode` of `auto status` is the normal one. Reading never writes: the monitor ends it
on its next run and records `lastEnd`. `lastEnd` is the record of the last priority that ended, `null` if none;
its `reason` is one of `cancelled`, `expired`, `week-exhausted`, `login-invalid`, `replaced`, `manual-swap`,
`account-removed`. `expiringElsewhere` is `null` or another account whose week is about to expire with leftover; it
only informs, a priority never leaves for it.

Events in `events.jsonl`: `priority.started` (`reason` `started` or `replaced`, with `until`), `priority.phase` (`action`
is the new phase) and `priority.ended` (`reason` as above). A priority that ends by itself (`expired`, `week-exhausted`,
`login-invalid`, `account-removed`) also sends one notice; one the owner ended (`cancelled`, `replaced`, `manual-swap`)
does not.

While a priority runs, the threshold, the near-reset rule, the ceiling, the projection, the minimum interval, the burn,
the harvest and the return to the preferred class do not move the account. A blocked or full 5 h window gives `relaying`;
a week at 99% or more ends it (`week-exhausted`); an invalid login ends it (`login-invalid`); a removed account ends
it (`account-removed`). The guard pause, the folder policy, the reservations and the exclusion of an account always win.
While `notifyOnly` is on, a swap that the run would make for a priority (the account entering after waiting, or coming
back after relaying) is announced, not made. The priority state is `priority.json`, with the end of the last one in
`priority-last-end.json`; an invalid file is ignored and the normal rule decides.

## Notification settings (`notify-config`)

Where the notices go is a chain: a program of yours (`notify.command`, when `notify.channel` is `auto`), then WhatsApp
when it is set up and connected, then the system notification, then the terminal and the log. The settings
`notify.channel`, `notify.kinds.*` and `notify.dialogTimeoutSeconds` already exist and need no confirmation. This
feature adds the program, and the two read commands an app needs to show the chain and to test it.

### The setting `notify.command`

Kind `command`; group `notifications`. The value is `null` (none) or a JSON list of texts: the program, then its
arguments. It runs without a shell, so nothing in it is interpreted, and the notice text arrives on its standard input.
`get` shows `{"key":"notify.command","kind":"command","value":null,"default":null,"isDefault":true}` or the list in
`value`. It is used only while `notify.channel` is `auto`; with another channel it is kept and ignored.

```
cca settings set notify.command '["/path/to/script","--flag"]' --events jsonl
cca settings set notify.command null --json
```

`set` takes the list as JSON text. `null` and `[]` clear it. Result as for every setting:
`{"version":1,"key","value","previous","changed"}`, with the list (or `null`) in `value` and `previous`.

What is checked, in this order, before anything is written or asked. A failure is `invalid-value` with a plain reason
that never repeats what was typed:

- the text is a JSON list of 1 to 16 non-empty texts, or `null` or `[]`;
- each text has at most 500 characters and no line break, NUL or other character that cannot be shown (the same
  characters the confirmation window refuses);
- the first text is an absolute path or a bare name; a path with a slash that is not absolute is refused;
- an absolute path is an existing executable file; a bare name is found in one of the folders of the `PATH` of the
  process;
- the confirmation summary fits in the 2000 characters the window shows. A longer one is refused, so the owner never
  agrees to something that was cut off.

Confirmation: setting a program needs the owner's button, so it needs `--events jsonl`. The question has action
`notify-command` and a summary that gives the exact program and each argument in quotes, says that the program will run
by itself whenever a notice is sent with the text on its standard input, and, when `notify.channel` is not `auto`, that
it is saved but not used until it is. Clearing needs no confirmation, with or without `--events jsonl`. Without
`--events jsonl`, a program is refused as `not-confirmed` (`detail.reason` `confirmation-required`); in a terminal, edit
the `notify` block of `auto.json` by hand. An `auto.json` that has only `{"notify":{"command":[...]}}` is still valid.

The audit line (`app.action`, `settings-set`) says `notify.command set (N items)` or `notify.command cleared`, never the
items. `cca auto simulate --with notify.command=...` is refused (`invalid-input`): a simulation sends nothing.

Arguments are visible to anyone who can list the processes of the machine while the program runs, and they are stored
in `auto.json` (readable by the owner only). Do not put a secret in them: use a small script that reads its secret from
a file only it can read.

### `cca notify test --json`

Sends one harmless text through the chain, with no confirmation. It says it is a test and that nothing was swapped.
Standard output is one JSON object; the log line of a run that fell back goes to standard error.

```json
{ "version": 1, "wouldUse": "os", "sentThrough": "os", "failed": false, "delivered": true, "errorCode": null }
```

- `wouldUse` and `sentThrough`: `command`, `whatsapp`, `os` or `fallback` (only the terminal and the log). `sentThrough`
  is `null` when the program failed.
- `delivered`: `true` when `sentThrough` is not `fallback` and nothing failed.
- `errorCode`: `null`, `command-failed` (the program failed; exit code 1; nothing of its output is shown) or
  `not-delivered` (no channel delivered it; exit code 0).
- With `--ask` the object also has `ask`; an app does not need it.

### `cca notify status --json`

Read-only; sends nothing. Keys: `version`, `settings` (`command` as a list or `null`, `channel`, `kinds`,
`dialogTimeoutSeconds`), `whatsapp` (`ready`, `skipped`, `not-installed`, `unsupported`, `status-failed`,
`not-connected` or `send-failed`), `os` (`null`, or `platform`, `notification` and `dialog`, each with `available`,
`program` and `detail`), `osSkippedBecause` and `wouldUse` (`command`, `whatsapp`, `os` or `fallback`).

Neither command has an app mode: they never ask for or give a confirmation.
