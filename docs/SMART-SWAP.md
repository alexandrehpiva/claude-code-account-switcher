# Smart swap

How unattended swapping (`cca auto --apply --unattended`) decides when to leave the active account and where to go. The same exit plan and destination order also drive the manual `cca auto`, which has no usage history and no harvesting.

## Goal

Get the most tokens out of every account, and leave an account before it hits its limit rather than after. Each account has two measured usage windows, a 5 hour window and a weekly window, each with a percentage and a reset time. Capacity that is not used before the reset is lost. A rule that looks only at percentages leaves too early, even when the reset is minutes away, and picks the emptiest destination without asking when each account's headroom expires.

The rule in short:

- If the window that holds the active account resets soon, keep using the account until it is nearly full instead of spending the headroom of another account that would not have expired.
- If the reset is far away, leave at the threshold (90% by default) so more than one account keeps headroom. If no account is below the threshold, keep using the accounts until all of them run out.
- If the recent pace says the account will run out soon, leave early, before the limit is hit.
- If any window is at or above the absolute ceiling (97% by default), or the account is blocked, leave immediately, without waiting for the next round and without the minimum interval between swaps.
- Weekly headroom of another account that is about to reset is spent first ("harvest"), then control returns to the original account.
- Among destinations, the headroom that expires first goes first.

## Terms

- **Effective percentage** of a window: the measured one, or 0 if the window's reset has already passed.
- **Worst window**: the window with the highest effective percentage. A blocked account counts as 100.
- **Headroom** of an account: 100 minus its worst window. It **expires** at the reset of its worst window.
- **Limiting window** of the active account: among the windows at or above the threshold, the one that resets last (it is the one that must reset for the account to drop below the threshold). If no window is at the threshold, the worst window.

## 1. When to leave the active account (exit plan)

1. **Blocked.** The active account is blocked by a usage limit: leave (`exit-blocked`). This ignores the minimum interval between swaps, a reservation and the adaptive check interval.
2. **Reset near.** The limiting window resets within `nearResetFiveHourMinutes` (5 hour window, default 45 minutes) or `nearResetWeekHours` (weekly window, default 12 hours). The account stays until `nearResetCeilingPercent` (default 98%). Between the threshold and that ceiling it is kept (`stay-near-reset`): swapping now would only spend the headroom of another account that was not going to expire. The exit percentage is the larger of that ceiling and the threshold.
3. **Reset far.** The account leaves at the threshold (`thresholdPercent`, default 90%), to keep capacity in more than one account (`exit-threshold`).
4. **Absolute ceiling.** Any window of the active account at or above `ceilingPercent` (default 97%) is an exit, whatever the threshold says (`exit-ceiling` when the threshold alone would not have left yet, for example with a threshold of 100%). Outside a near reset it applies to every window; with a near reset the pin of rule 2 holds until its own ceiling. An exit at or above the ceiling is urgent (see below). With the defaults, an active account at 99.6% leaves for the best alternative on the very check that sees it, even right after another swap.
5. **Projection.** See the next section. If the projected usage reaches 100% minus `safetyMarginPercent` inside `projectionHorizonMinutes`, the account leaves early (`exit-projected`), even below the threshold or the ceiling.
6. **A resetting window is not enough if the other one is full.** With the 5 hour window at 95% resetting in 20 minutes and the weekly window at 92% resetting in days, the limiting window is the weekly one (it resets last), so the reset is far and the account leaves at the threshold.

### Urgent exits

An exit is urgent when the account is blocked, is at or above the ceiling, is projected to reach 100% (not just the margin) inside the horizon, or when Claude Code has just reported a limit (`--limit-hit`, see below). An urgent exit skips the minimum interval between swaps (`minMinutesBetweenSwaps`), because being stranded on a full account costs more than swapping twice in a short time. It still respects a reservation by another holder, unless the account is blocked.

### Projection

For each window (5 hour and weekly) the history gives the points of the same period of the window (same reset time) within the last `projectionLookbackMinutes` (default 30). Three rates are computed, in percentage points per minute:

- short: the slope between the first and the last point of the last `projectionShortMinutes` (default 5);
- long: the slope between the first and the last point of the lookback;
- peak: the highest rate between two consecutive points (bursts).

The pessimistic rate is the largest of the three (never below 0) times `projectionSafetyFactor` (default 1.25), which covers agents and sessions that start between two measurements. Without at least two points there is no rate and no projection.

```
rate       = max(short, long, peak) * projectionSafetyFactor
minutes    = min(projectionHorizonMinutes, minutes until the window resets)
projected  = current + rate * minutes
to100      = (100 - current) / rate            (minutes until 100%)
limit      = 100 - safetyMarginPercent         (100 when the reset comes before the horizon)
exceeds    = rate > 0 and projected >= limit
```

The projection stops at the reset: a window that resets before it would overflow loses nothing, so it only counts when it would reach 100% before then. The projection must be rising to count; a flat window close to the limit is handled by the ceiling, not by the projection. The decision reports the rate, the projected percentage and the minutes to 100% (the lead time before the limit).

A reserved active account is kept (unless blocked), and the minimum interval between swaps (`minMinutesBetweenSwaps`, default 30) holds any exit that is not urgent.

### An active account that cannot be measured

A limited account may not answer the usage command. If the active account has no current measurement but the latest earlier measurement in the history had it at or above the ceiling (or blocked) and the reset of that window has not passed, the decision uses that measurement: usage never drops before a reset. The message says that the account could not be measured and how old the evidence is. With an earlier measurement below the ceiling, or no history, the account is not swapped blindly (`active-not-measured`).

## 2. Where to go (destination order)

**Candidates.** An account is a candidate if it:

- is in the vault and is not the active account or the same real account as the active one;
- is permitted by the folder policy for every folder of the `claude` sessions open right now (with no sessions, the default rule applies; if the sessions cannot be listed, only accounts of the preferred class qualify);
- is not reserved by another holder;
- has been measured and is not blocked;
- is not a parked account whose vault copy may be stale (its token may have been renewed elsewhere);
- has headroom of at least `minCandidateSlackPercent` (default 5%).

An account that was never measured is never a candidate.

**Order**, in tiers:

1. **Harvest.** The weekly window resets within `harvestWeekHours` (default 12 hours) and at least `harvestMinSlackPercent` (default 5%) is left, both in the week and in the worst window.
2. **Below the threshold.**
3. **At or above the threshold.** It qualifies only if it is lighter than the active account, so with nobody below 90% the accounts are used until all run out.

Within each tier: the headroom that **expires first** goes first (earliest deadline first; an unknown expiry goes last), then the one with more headroom, then the preferred class (`preferClass`, default `work`), then the id.

A swap waits (`wait`) only when the active account is blocked and no candidate qualifies. A non-blocked account with no better candidate stays where it is (`no-lighter`).

## 3. Harvesting expiring headroom

When the active account does not need to leave, and a candidate is in the harvest tier, and the active account is not itself harvesting (its own week does not reset within `harvestWeekHours`), the run swaps to that candidate (`harvest-expiring`). It respects the minimum interval and a reservation of the active account. The harvest is remembered in `auto-state.json`: the harvested account, the account it came from, and the reset of the harvested week.

The harvest ends by itself:

- When the leftover runs out. The harvested account has its reset near, so it keeps going to the ceiling (98%) or until the projection says it will overflow, then leaves by the normal destination order.
- When the harvested week resets. The run returns to the original account (`harvest-return`) if that account is still a candidate below the threshold. Otherwise the normal rule applies, the harvest stays recorded, and the return can happen on a later run.

There is no ping-pong: after a harvest the harvested account is either below the minimum leftover or in its new week (outside the horizon), and neither condition brings it back as a harvest. An out and back trip is two swaps, and the minimum interval applies to both.

## 4. Return to the preferred class

If the active account is not of the preferred class and an account of that class has its worst window at or below `thresholdPercent - returnMarginPercent` (default 70%), the run returns to it (`return-preferred`), but only if its headroom expires no later than the active account's headroom. Without this condition, the return would undo the expiry order (and a harvest) half an hour later.

## 5. Check interval and the schedule

launchd runs the job at a fixed `StartInterval` (60 seconds by default; `cca auto install-schedule --every <seconds>` changes it, minimum 30). Every run starts by reading `nextCheckAt` from `auto-state.json`. Before that time it exits at once, without measuring, deciding or logging. From that time on (with 10 seconds of slack for launchd jitter) it measures, decides and then writes the next `nextCheckAt`. The tick is therefore the shortest possible interval.

The next interval is a pure function of the active account's worst window, its exit percentage (the smaller of the exit percentage and the ceiling), its pessimistic rate and whether it is blocked. It is clamped between `checkMinSeconds` (default 30) and `checkMaxSeconds` (default 300, the idle ceiling):

- blocked, at the exit, or at or above the ceiling: `checkMinSeconds`;
- the decision is to wait (no destination): `checkMaxSeconds`, because measuring faster would not change anything;
- not evaluated (no measurement): twice `checkMinSeconds`;
- otherwise the smaller of `checkMinSeconds + (checkMaxSeconds - checkMinSeconds) * min(1, distance / 20)`, where `distance` is the percentage points left until the exit, and, when the account is rising, `distance / rate * 60 / 4` seconds (four measurements before it would reach the exit).

After a swap, or a refused or failed attempt, the next check is `checkMinSeconds` away.

Even before `nextCheckAt` a run becomes due when the files Claude Code keeps current (the statusline and rate-limit header files; no process is started and the usage command is not run) already show the active account blocked or at or above the ceiling. A limit that appears between two checks therefore does not wait for the next one.

**Measurement cache.** The usage cache has a 5 minute TTL, which would make an interval shorter than that pointless. A due scheduled run therefore measures again, ignoring the cache, but never twice within `minMeasureSeconds` (default 30): a due run closer than that to the last real measurement (`lastMeasuredAt`) reuses the cache. Runs that are not scheduled (`cca auto --apply --unattended` by hand) keep using the cache, and `--fresh` or `--limit-hit` always measure.

**Trade-off.** A short interval reacts faster but runs `claude -p /usage` for every measurable account more often (each is a short process that does not use the model) and writes the history, the cache and the state more often. The adaptive policy spends that cost only when an account is near an exit or rising fast, and falls back to one measurement every 5 minutes when everything is calm. If the usage source is a concern, raise `--check-min-seconds`, `--min-measure-seconds` or `--every`; if reaction time matters more, lower them.

## 6. Limit reports

Claude Code can report a limit as soon as a response fails. `scripts/on-limit-hook.sh` runs `cca auto --apply --unattended --limit-hit` in the background from a `StopFailure` hook. `--limit-hit` ignores the adaptive wait (it is not subject to `nextCheckAt`, even combined with `--scheduled`), measures again ignoring the cache, and makes any exit urgent, so it skips the minimum interval between swaps. If the measurement shows the active account blocked, or an exit applies (threshold, ceiling, projection), it swaps to the best alternative with headroom; otherwise it does nothing.

## 7. Explanation

Every decision comes with a sentence stating the reason and the numbers (written to `auto.log` and to the `message` of the event), the exit plan (`plan`, with the ceiling, the projected percentage, the rate and the minutes to the limit) and the destination ranking (`ranking`) with each candidate's headroom and expiry. `cca auto simulate` shows this for the current state without swapping, measuring or writing anything. It reads the last stored measurements, with their age, and prints the action and reason, the exit plan, the destination ranking and the excluded accounts with the reason. Use `--json` for a stable machine readable form.

### Synthetic scenarios

`cca auto simulate --scenario <name>` runs fictional accounts (`work-a` active, `work-b`, `personal`) through the same decision with the parameters of `auto.json`, and prints the synthetic measurements, the three rates, the projection, the decision and the lead time. It reads `auto.json` and nothing else. The scenarios with the default parameters:

| Scenario          | Setup                                                                                    | Result                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `parallel-agents` | five agents; 5 h window 55% to 70% in 5 minutes (3 points/min), last swap 20 minutes ago | rate 3.75/min (3 times 1.25), 107.5% in 10 minutes, 100% in about 8 minutes: swaps to `work-b` (`exit-projected`), 8 minutes before the limit |
| `near-ceiling`    | 5 h window at 99.6%, reset far, last swap 2 minutes ago                                  | swaps to `work-b` (`exit-threshold`, urgent: the minimum interval does not hold it)                                                           |
| `blocked`         | blocked at 100%, last swap 1 minute ago                                                  | swaps to `work-b` at once (`exit-blocked`)                                                                                                    |

Without the projection, the `parallel-agents` account would leave only at 90%, about 7 minutes later at 3 points per minute and about 3 minutes before the limit.

## 8. Unchanged behaviour

Minimum interval between swaps (except for urgent exits), reservations, the folder policy, stale vault copies, "never swap to an unmeasured account", the single "no candidate" notification, and the refusal to swap right after a write to the default login. A swap refused for a recent write is retried in the same run (up to 4 attempts, 15 seconds apart) and, if all fail, repeated on the next run.

## Parameters

All parameters live in `auto.json` with defaults; `cca auto enable` changes them, and an omitted option keeps the current value.

| Option of `cca auto enable`  | Field                       | Default | Purpose                                                                                     |
| ---------------------------- | --------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `--threshold`                | `thresholdPercent`          | 90      | Leave here when the reset is far                                                            |
| `--near-reset-5h-min`        | `nearResetFiveHourMinutes`  | 45      | A 5 hour reset within this many minutes counts as near                                      |
| `--near-reset-week-h`        | `nearResetWeekHours`        | 12      | A weekly reset within this many hours counts as near                                        |
| `--near-reset-ceiling`       | `nearResetCeilingPercent`   | 98      | How far to go with a near reset                                                             |
| `--min-candidate-slack`      | `minCandidateSlackPercent`  | 5       | Minimum headroom of a destination                                                           |
| `--projection-horizon-min`   | `projectionHorizonMinutes`  | 10      | Horizon of the projection                                                                   |
| `--projection-lookback-min`  | `projectionLookbackMinutes` | 30      | History used for the pace                                                                   |
| `--harvest-week-h`           | `harvestWeekHours`          | 12      | Another account's weekly reset counts as soon                                               |
| `--harvest-min-slack`        | `harvestMinSlackPercent`    | 5       | Minimum leftover worth two swaps                                                            |
| `--ceiling`                  | `ceilingPercent`            | 97      | Any window at or above this leaves at once, skipping the minimum interval                   |
| `--safety-margin`            | `safetyMarginPercent`       | 3       | The projection leaves at 100 minus this margin inside the horizon                           |
| `--projection-short-min`     | `projectionShortMinutes`    | 5       | Window of the short-term rate                                                               |
| `--projection-safety-factor` | `projectionSafetyFactor`    | 1.25    | Multiplier on the measured rate (minimum 1)                                                 |
| `--check-min-seconds`        | `checkMinSeconds`           | 30      | Shortest wait between checks (near an exit or rising fast)                                  |
| `--check-max-seconds`        | `checkMaxSeconds`           | 300     | Longest wait between checks (idle)                                                          |
| `--min-measure-seconds`      | `minMeasureSeconds`         | 30      | Minimum time between two real measurements                                                  |
|                              | `minMinutesBetweenSwaps`    | 30      | Minimum interval between swaps; edit the file to change it                                  |
|                              | `preferClass`               | `work`  | Preferred class; edit the file to change it                                                 |
|                              | `returnMarginPercent`       | 20      | Margin below the threshold for returning to the preferred class; edit the file to change it |

The history that feeds the projection is `usage-history.json`: the last 6 hours, at most 100 points per account, ids, times and percentages only. It is recorded on every run with `--apply`, for measured accounts only. `auto-state.json` also holds `nextCheckAt` and `lastMeasuredAt`. The launchd tick is not a field of `auto.json`: it is the `--every` of `cca auto install-schedule`. Keep `projectionHorizonMinutes` at least twice `checkMaxSeconds` (in minutes) so that two idle checks fit inside the horizon.

## Trade-offs

- Weekends of resets produce more swaps (a harvest and its return) and fewer pointless swaps near a reset.
- Percentages of different plans (for example Pro and Team) are not the same number of tokens. The order compares percentage and deadline, not absolute tokens, because the plan size is not known.
- Without stored history the projection does nothing; the ceiling and the blocked rule still apply.
- Several agents that start between two measurements are only seen at the next one; the safety factor and the short check interval near an exit are what cover that gap.
- Files written by a newer version have fields that an older version (which validates strictly) rejects. Going back to an older version requires rewriting `auto.json` with `cca auto enable` from that version.

## Alternatives that were rejected

- **Value at risk = headroom divided by time to reset.** It inverts the intended example: an account with 62% that expires in about 5.5 days (0.46 %/h) would rank behind one with 100% that expires in 7 days (0.6 %/h), although the first headroom expires sooner. For perishable capacity the order by deadline (earliest deadline first) wastes nothing when everything can be used; the ratio measures pressure, not order.
- **Harvest the 5 hour window too.** Every account has a 5 hour window that resets every 5 hours; harvesting it would mean swapping constantly. The budget that is really lost is the weekly one.
- **Always rebalance by expiry** (swap even below the threshold whenever another account expires earlier). It swaps too much for a small gain; the harvest covers the case that matters, leftovers that expire within hours.
- **Projection by average rate.** It smooths the bursts that make accounts overflow; the largest of the short, long and peak rates is pessimistic on purpose.
- **A fixed short interval.** Measuring every 30 seconds all day would run the usage command thousands of times for an idle account; the interval adapts instead.
