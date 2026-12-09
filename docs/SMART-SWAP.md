# Smart swap

How unattended swapping (`cca auto --apply --unattended`) decides when to leave the active account and where to go. The same exit plan and destination order also drive the manual `cca auto`, which has no usage history and no harvesting.

## Goal

Get the most tokens out of every account. Each account has two measured usage windows, a 5 hour window and a weekly window, each with a percentage and a reset time. Capacity that is not used before the reset is lost. A rule that looks only at percentages leaves too early, even when the reset is minutes away, and picks the emptiest destination without asking when each account's headroom expires.

The rule in short:

- If the window that holds the active account resets soon, keep using the account until it is nearly full instead of spending the headroom of another account that would not have expired.
- If the reset is far away, leave at the threshold (90% by default) so more than one account keeps headroom. If no account is below the threshold, keep using the accounts until all of them run out.
- If the recent pace says the account will run out before the next run, leave early.
- Weekly headroom of another account that is about to reset is spent first ("harvest"), then control returns to the original account.
- Among destinations, the headroom that expires first goes first.

## Terms

- **Effective percentage** of a window: the measured one, or 0 if the window's reset has already passed.
- **Worst window**: the window with the highest effective percentage. A blocked account counts as 100.
- **Headroom** of an account: 100 minus its worst window. It **expires** at the reset of its worst window.
- **Limiting window** of the active account: among the windows at or above the threshold, the one that resets last (it is the one that must reset for the account to drop below the threshold). If no window is at the threshold, the worst window.

## 1. When to leave the active account (exit plan)

1. **Blocked.** The active account is blocked by a usage limit: leave (`exit-blocked`). This ignores the minimum interval between swaps and a reservation.
2. **Reset near.** The limiting window resets within `nearResetFiveHourMinutes` (5 hour window, default 45 minutes) or `nearResetWeekHours` (weekly window, default 12 hours). The account stays until `nearResetCeilingPercent` (default 98%). Between the threshold and the ceiling it is kept (`stay-near-reset`): swapping now would only spend the headroom of another account that was not going to expire. The exit percentage is the larger of the ceiling and the threshold.
3. **Reset far.** The account leaves at the threshold (`thresholdPercent`, default 90%), to keep capacity in more than one account (`exit-threshold`).
4. **Projection.** The consumption pace of each window is the highest rate (percentage points per minute) between consecutive measurements of the same period of the window (same reset time) within the last `projectionLookbackMinutes` (default 30). The percentage is projected `projectionHorizonMinutes` ahead (default 10: the age of the measurement plus the next 5 minute run), never past the window's reset. If any window reaches 100%, the account leaves early (`exit-projected`), even below the threshold or the ceiling. The highest rate between pairs is deliberately pessimistic, because consumption comes in bursts. Without at least two measurements there is no projection.
5. **A resetting window is not enough if the other one is full.** With the 5 hour window at 95% resetting in 20 minutes and the weekly window at 92% resetting in days, the limiting window is the weekly one (it resets last), so the reset is far and the account leaves at the threshold.

A reserved active account is kept (unless blocked), and the minimum interval between swaps (`minMinutesBetweenSwaps`, default 30) holds any non-blocked exit.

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

## 5. Explanation

Every decision comes with a sentence stating the reason and the numbers (written to `auto.log` and to the `message` of the event), the exit plan (`plan`) and the destination ranking (`ranking`) with each candidate's headroom and expiry. `cca auto simulate` shows this for the current state without swapping, measuring or writing anything. It reads the last stored measurements, with their age, and prints the action and reason, the exit plan, the destination ranking and the excluded accounts with the reason. Use `--json` for a stable machine readable form.

## 6. Unchanged behaviour

Minimum interval between swaps (except for a blocked active account), reservations, the folder policy, stale vault copies, "never swap to an unmeasured account", the single "no candidate" notification, and the refusal to swap right after a write to the default login. A swap refused for a recent write is retried in the same run (up to 4 attempts, 15 seconds apart) and, if all fail, repeated on the next run.

## Parameters

All parameters live in `auto.json` with defaults; `cca auto enable` changes them, and an omitted option keeps the current value.

| Option of `cca auto enable` | Field                       | Default | Purpose                                                                                     |
| --------------------------- | --------------------------- | ------- | ------------------------------------------------------------------------------------------- |
| `--threshold`               | `thresholdPercent`          | 90      | Leave here when the reset is far                                                            |
| `--near-reset-5h-min`       | `nearResetFiveHourMinutes`  | 45      | A 5 hour reset within this many minutes counts as near                                      |
| `--near-reset-week-h`       | `nearResetWeekHours`        | 12      | A weekly reset within this many hours counts as near                                        |
| `--near-reset-ceiling`      | `nearResetCeilingPercent`   | 98      | How far to go with a near reset                                                             |
| `--min-candidate-slack`     | `minCandidateSlackPercent`  | 5       | Minimum headroom of a destination                                                           |
| `--projection-horizon-min`  | `projectionHorizonMinutes`  | 10      | Horizon of the projection                                                                   |
| `--projection-lookback-min` | `projectionLookbackMinutes` | 30      | History used for the pace                                                                   |
| `--harvest-week-h`          | `harvestWeekHours`          | 12      | Another account's weekly reset counts as soon                                               |
| `--harvest-min-slack`       | `harvestMinSlackPercent`    | 5       | Minimum leftover worth two swaps                                                            |
|                             | `minMinutesBetweenSwaps`    | 30      | Minimum interval between swaps; edit the file to change it                                  |
|                             | `preferClass`               | `work`  | Preferred class; edit the file to change it                                                 |
|                             | `returnMarginPercent`       | 20      | Margin below the threshold for returning to the preferred class; edit the file to change it |

The history that feeds the projection is `usage-history.json`: the last 6 hours, at most 100 points per account, ids, times and percentages only. It is recorded on every run with `--apply`.

## Trade-offs

- Weekends of resets produce more swaps (a harvest and its return) and fewer pointless swaps near a reset.
- Percentages of different plans (for example Pro and Team) are not the same number of tokens. The order compares percentage and deadline, not absolute tokens, because the plan size is not known.
- Without stored history the projection does nothing.
- Files written by a newer version have fields that an older version (which validates strictly) rejects. Going back to an older version requires rewriting `auto.json` with `cca auto enable` from that version.

## Alternatives that were rejected

- **Value at risk = headroom divided by time to reset.** It inverts the intended example: an account with 62% that expires in about 5.5 days (0.46 %/h) would rank behind one with 100% that expires in 7 days (0.6 %/h), although the first headroom expires sooner. For perishable capacity the order by deadline (earliest deadline first) wastes nothing when everything can be used; the ratio measures pressure, not order.
- **Harvest the 5 hour window too.** Every account has a 5 hour window that resets every 5 hours; harvesting it would mean swapping constantly. The budget that is really lost is the weekly one.
- **Always rebalance by expiry** (swap even below the threshold whenever another account expires earlier). It swaps too much for a small gain; the harvest covers the case that matters, leftovers that expire within hours.
- **Projection by average rate.** It smooths the bursts that make accounts overflow; the highest rate between pairs is pessimistic on purpose.
