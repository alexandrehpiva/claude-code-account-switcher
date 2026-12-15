# ADR 0002: priority by time, modes and the week windows

Status: accepted.

## Context

The automatic swap had one rule and a few numbers. Three needs came up that the rule did not cover.

- Sometimes one account should stay in the slot for the next hours, whatever the rule thinks: a long task that must not be moved, or an account to spend first.
- The use of a week that is about to expire (the burn and the harvest) was a side effect of two numbers, not a choice. The window was 12 h, accepted any number, and turning `burnExpiring` off did not turn the harvest off.
- The schedule did not know about a swap the owner made by hand, so a swap to an account above the threshold could be undone by the next scheduled check, seconds later. And there was no way to see why the monitor did what it did, to try a setting without saving it, or to keep an account out of automatic choices.

The default decision works well and must stay the default. Nothing is removed; a run with no new setting decides exactly as before, except for the change of the week window described below. An older `cca` must not break when it meets the new state.

## Decisions

### Priority needs unattended swapping to be on

`cca priority start` is refused with `not-authorized` unless `auto.json` already authorizes unattended swapping. A priority is carried out by the unattended run, so without the authorization nothing would move the slot back to the account. It also means a priority never grants `cca` power it did not have: it chooses, among what `cca` may already do alone, which account to keep. An app can show its button disabled while swapping is off, and say why.

### A manual swap ends the priority

A swap the owner makes by hand (`cca swap`, `--undo`, the app's Use button) to another account ends the priority with `manual-swap`. The two other readings were worse. Letting the priority win would undo the owner's explicit choice a few seconds later. Pausing the priority would leave a state nobody can see. The owner's last action is the one that stands, and the confirmation of the swap says what it ends: "This ends the priority of <label> (hh:mm left)". A swap to the priority's own account does not end it. A swap an agent asks for through MCP does not end it either: the MCP rules for agents are unchanged, and ending a priority is left to the owner's own commands.

### Relay and return

A priority whose 5 hour window is full (blocked, or at `--stop-at`) does not stop the work: the normal rule uses another account, preferring one whose week is about to expire, the priority shows the phase `relaying` with where the slot is and when the window reopens, and the slot goes back when it does (`priority-return`), until the deadline. The alternatives were to end the priority at the first full window, which defeats it, or to keep the account in the slot while it is blocked, which stops every session on it. A week at 99% ends the priority (`week-exhausted`), because the account cannot come back before the weekly renewal.

### Bounds: 15 minutes to 72 hours

The duration is `hh:mm`, from 00:15 to 72:00, and `extend` cannot take the end past 72 hours from now. Below a quarter of an hour a priority costs a swap and returns little; the upper bound keeps it a temporary override of the rule and not a way to switch the rule off. The end is stored as an absolute instant, so the time zone, summer time and a computer that sleeps do not move it.

### Own files instead of fields in `auto.json`

`auto.json` is validated strictly: a `cca` that does not know a field rejects the whole file, and unattended swapping stops. So the new state goes in files of its own, next to it: `auto-modes.json` (mode, notify-only, respect for a manual swap, the week switch, balance parameters, excluded accounts, markers of one-time changes), `priority.json` and `priority-last-end.json`. Reading them never throws (a missing, broken or newer file is the defaults, or no priority); a write refuses to replace a file it cannot read, since it may belong to a newer version.

An older `cca` does not know these files and never opens them. It decides with the default rule: it ignores the mode, notify-only, the respect for a manual swap, the exclusions and a priority, and it swaps in cases the new version would hold. Nothing breaks, but the settings are not honored until the new version is back. A priority left on disk is still in force if its deadline has not passed, and ends as `expired` on the next run otherwise.

The accounts excluded from automatic swaps are kept in `auto-modes.json` and not in the account registry, for the same reason: the registry is strict, and a new field in it would make an older `cca` reject the registry, which is worse than ignoring an exclusion. See "Points the design left open" below.

### The week window rule

The two week windows (`harvestWeekHours` and `nearResetWeekHours`) are whole hours before the weekly renewal, in multiples of 5, with a minimum of 5, no maximum and a default of 15 (it was 12). A window of 0 is refused: to not use the week, turn the switch `weekExpiryEnabled` off. The multiple of 5 is not arbitrary: usage is spent in 5 hour windows, and 15 h holds three of them, which is what it takes to spend the leftover of a week before it renews; 12 h holds two and 2 spare hours. There is no maximum because no limit was asked for and a week has only 168 hours (a larger value reads as "always"); a screen can show what share of the week a window is, as information.

The comparison on synthetic loads (`tools/sim/CALIBRATION.md`) does not show 15 h better than 12 h or 10 h on blocks per day or on leftover; the two are within noise and 10 h is the more cautious. 15 h was chosen for the reason above, and the more cautious value is one setting away.

Someone who changed nothing gets the burn and the harvest 3 hours earlier. A window saved as exactly 12 is moved to 15 on the first run of the monitor, field by field, once, under the lock of `auto.json`, with the marker `week-window-15` in `auto-modes.json`, the event `config.migrated` and a notice. A value saved as anything else that is allowed is kept. A value that is not allowed in a saved file never stops the monitor: it reads as 15 with a notice and the file is left alone until the owner saves.

### Respect my manual swap is off by default

`respectManualMinutes` defaults to 0. Turning it on by default would change the behaviour of a decision that works well. When it is on, within that many minutes after a swap made by hand, the moves that can wait are held (`manual-swap-respected`) and the ones that cannot (a blocked account, the absolute ceiling, a projection that overflows or runs out, a limit just reported) are not.

### Notify-only has a narrow scope

`notifyOnly` leaves the decision as it is and changes only whether it is carried out: the decision is written (with `applied: false`), the owner gets one notice with where the slot would go and why, and the same decision is not announced twice in a row. It applies to every mode, to the swaps of the week that is about to expire and to the swaps a priority would make on its own. It does not hold what the owner asks for directly: `cca swap` and `cca priority start` swap. A guard pause keeps its own behaviour.

### Balance joins the selector; the variable still wins

Balance mode (the decision of section 11 of `docs/SMART-SWAP.md`) is selectable with `autoMode`, with the calibrated values as defaults: 25 points of difference, a floor of 15%, week weight 1.5, pressure by the maximum of the two windows, and the interval of `auto.json`. The default mode stays `default`. The environment variable `CCA_AUTO_MODE=balance` keeps working and wins over the file for the process that reads it, so what was set before continues to apply; `settings get` shows the value in force as `effective`. Any other value of the variable, or none, leaves the file to decide.

### Precedence

When two rules want different things, the one higher in the list decides: hard limits (guard pause, authorization, folder policy, reservations, exclusions), then priority, then the week about to expire, then respect for a manual swap, then balance or the rest of the default. Notify-only is not in the list: it changes whether the decision is carried out, not what it is.

### What was left out on purpose

There is no limit on how many priorities can be started, no lock on the settings, no confirmation for `stop`, `extend` or an exclusion (they only give control back or narrow what `cca` does alone), and no cap on the week windows. The only confirmation added is the one for `priority start`, because it overrides the rule for hours.

## Points the design left open, and what the code does

- **Where the exclusion is stored.** A flag on the account in the registry was the natural place. The registry is strict, so an older `cca` would have rejected the whole file. The list is in `auto-modes.json` and `cca status --json` shows `excludedFromAuto` on each account, always a boolean. The cost is that an older `cca` ignores the exclusion.
- **The exit by threshold is urgent.** It is not held by the minimum interval between swaps, so the interval cannot protect a swap made by hand. The rule that does is `respectManualMinutes`, and it is the only thing between a swap made by hand and the next check. That is why it exists as its own setting and holds the exit by threshold and the early projection, and why a block, the ceiling and an overflowing projection are not held.
- **Notify-only and a priority.** A swap the run would make for a priority (entering after waiting, or coming back after a relay) is announced, not made. A priority the owner starts is not held: `priority start` swaps at once, as `cca swap` does.
- **MCP.** A swap an agent asks for through MCP does not end a priority, and an excluded account is refused by MCP when the agent names it (`cca_recommend` does not offer it either). Both follow from the rule that the agent's tools narrow, and never widen, what the owner decided.
- **What counts as the owner's swap.** The journal origin `manual-swap` (the terminal) or `app` (the app's window), and it must be the newest committed swap. A swap from the schedule, the limit hook, a client, an agent or from outside `cca` does not count.
- **Several accounts in the week window.** The one that renews first goes first, as before.
- **A priority on an excluded account.** It is allowed. The exclusion narrows what `cca` chooses alone; a priority is the owner's choice.

## Consequences

- The week windows of everyone who did not change them move from 12 h to 15 h once, with a notice. More back and forth between accounts is expected, and more cases of an account taken to its block.
- Going back to an older `cca` after using the new settings is possible, but the older one ignores them. Turn them off first if that matters.
- The simulator (`pnpm sim`) and `cca auto simulate` know the new decision: `--with` tries a setting without saving it, and five scenarios play the priority cases with fictional accounts.
- Real consumption per plan is not measured. The window rule and the balance values rest on synthetic loads, and say so.
