# ADR 0003: automatic swap is on by default

Status: accepted.

## Context

Until now unattended swapping was opt-in. With no `auto.json`, `cca` swapped nothing, and a person had to run `cca auto enable` and `cca auto install-schedule` before the tool did what it exists to do: move to another account before the one in use hits its limit. Someone who installed the schedule and forgot the first step got a job that ran every minute and did nothing, and the only sign was a warning in a command they might never run.

The decision of the owner of the project is that swapping by itself is the default, because it is the reason `cca` exists.

Constraints that stay: a guard pause beats every other rule, an older `cca` must not break when it meets what a newer one wrote, `auto.json` is validated strictly, and no command may install a schedule or a hook without being asked.

## Decision

With no `auto.json`, `cca` behaves as if the file held `enabled` true, `unattended` true, `authorizedBy` `default` and `authorizedAt` null, with every parameter at its default. The default lives in code (`defaultAutoConfig()`); nothing is written for it. A single function (`effectiveAutoConfig`) gives the configuration a process acts on, and `isUnattendedAllowed(null)` is true, so the monitor, the limit hook, `priority start`, `settings`, `auto status`, `auto config`, `wake` and the MCP tools all agree.

A file that exists always wins over the default. This change never rewrites a file and never switches one on.

- `cca auto disable` with no file writes one: `enabled` false, `unattended` false, `authorizedBy` null, `authorizedAt` null, everything else at the default. "Off" has to persist, and an absent file now means on. On a file that is already off it writes nothing.
- A file first created from the default by another writer (`settings set`, `auto config --burn-expiring`, the `cca_setting` tool) holds the default: on, `authorizedBy` `default`. It changes nothing about what runs. `settings set autoSwap false` on a missing file writes it off with `authorizedBy` null.
- `cca auto enable` after a disable turns it on again and records `the user, via cca auto enable`.
- Writing `autoSwap` true in the app mode keeps its confirmation. Turning it off is always allowed and asks nothing.
- The schema of `auto.json` does not change. `authorizedBy` is a free nullable string, so `default` is a valid value, and the file `auto disable` writes has the same fields as the one `enable` writes.
- The installer and `cca auto install-schedule` stay as they are. The schedule and the limit hook are what run the monitor; the default means that once one exists nothing else has to be enabled. `install-schedule` warns only when the file says swapping is off.

The owner is told in two ways. While there is no `auto.json`, `auto status` and `auto config` carry the notice `auto-default-on` (a `Warning:` line in text output), derived from the files and gone as soon as a file exists. And the first monitor run that acts on the default (a scheduled run, the limit hook, a client) sends one notification with the same text and how to turn it off, following the pattern of the 12 h to 15 h migration: the marker `auto-default-on` in `auto-modes.json` is written first under its lock, then the event `config.default-on`, then the notification. The marker keeps it from repeating; a failed notification is not retried and never stops the run.

The setting `autoSwap` has the default `true` in `settings schema`, and `cca capabilities` lists the feature `auto-default-on` so an app knows this `cca` has it.

## Consequences

What happens to each population:

1. **A file with `enabled` true.** Nothing changes. It is not rewritten and nothing is announced.
2. **A file turned off by its owner (`auto disable`, the app, or by hand).** Nothing changes. It stays off and is never switched on.
3. **A file that was never enabled** (`enabled` false, `authorizedBy` null, typically left by an earlier `settings set` or `config --burn-expiring`). It stays off, by the same rule: a file that exists wins. This is the one case where the old behaviour is kept and the new default does not reach: such a person may expect "on by default" and will find it off. `cca auto enable` turns it on.
4. **No file.** Automatic swap is on. If the schedule or the limit hook is installed, swaps start at the next run, and the owner is told once. The notice stays in `auto status` until a file exists.
5. **An older `cca` reading what this one wrote.** It knows no default: with no file it swaps nothing. A file written by this version is read as usual, because no field was added. The marker `auto-default-on` sits in `auto-modes.json`, which an older `cca` does not open.

Other consequences:

- Someone who had the schedule installed and never ran `cca auto enable` starts swapping on upgrade. That is the intent, and the first-run notification and the notice say how to stop it.
- The check "is unattended swapping allowed" is no longer a test for a file. Code that needs the configuration goes through `effectiveAutoConfig`, so a new caller cannot read a missing file as off by mistake.
- Someone whose `auto.json` was created from the default by a command they ran (`authorizedBy` `default`) is not sent the first-run notification, and the notice of `auto status` covers only the case with no file. This is accepted: the file is the result of something they did themselves, and it holds an explicit on.
- `cca auto disable` can now create `auto.json` where it used to print "already off" and write nothing.

## Alternatives that were rejected

- **Write the default into `auto.json` at install or first run.** It would make "on" a file like any other, but it means `cca` writes an authorization on its own, it needs a migration for the file's absence, and it changes the file an older `cca` reads. Keeping the default in code writes nothing.
- **Switch on existing files that were never enabled.** It would reach population 3, but it would rewrite or override a file a person may have left off on purpose, which this decision says never happens.
- **Add a field such as `defaultOn` to `auto.json`.** The strict schema would make an older `cca` reject the file and stop swapping.
- **Install the schedule from the installer.** It would complete the default, but nothing in this change installs a job or a hook; that stays an explicit step the owner can choose to add.
