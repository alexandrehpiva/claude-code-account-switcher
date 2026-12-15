# Smart swap

How unattended swapping (`cca auto --apply --unattended`) decides when to leave the active account and where to go. The same exit plan and destination order also drive the manual `cca auto`, which has no usage history and no harvesting.

## Goal

Get the most tokens out of every account, and leave an account before it hits its limit rather than after. Each account has two measured usage windows, a 5 hour window and a weekly window, each with a percentage and a reset time. Capacity that is not used before the reset is lost. A rule that looks only at percentages leaves too early, even when the reset is minutes away, and picks the emptiest destination without asking when each account's headroom expires.

The rule in short:

- If the window that holds the active account resets soon, keep using the account until it is nearly full instead of spending the headroom of another account that would not have expired.
- If the reset is far away, leave at the threshold (85% by default) so more than one account keeps headroom. If no account is below the threshold, keep using the accounts until all of them run out.
- If the recent pace says the account will run out soon, leave early, before the limit is hit.
- If any window is at or above the absolute ceiling (97% by default), or the account is blocked, leave immediately, without waiting for the next round and without the minimum interval between swaps.
- Weekly headroom of another account that is about to reset is spent first ("harvest"), then control returns to the original account.
- Among destinations, the headroom that expires first goes first, but a destination that would run out within minutes under the current load is passed over for one that lasts (see "Capacity and runway").

## Terms

- **Effective percentage** of a window: the measured one, or 0 if the window's reset has already passed.
- **Worst window**: the window with the highest effective percentage. A blocked account counts as 100.
- **Headroom** of an account: 100 minus its worst window. It **expires** at the reset of its worst window.
- **Limiting window** of the active account: among the windows at or above the threshold, the one that resets last (it is the one that must reset for the account to drop below the threshold). If no window is at the threshold, the worst window.

## 1. When to leave the active account (exit plan)

1. **Blocked.** The active account is blocked by a usage limit: leave (`exit-blocked`). This ignores the minimum interval between swaps, a reservation and the adaptive check interval.
2. **Reset near.** The limiting window resets within `nearResetFiveHourMinutes` (5 hour window, default 45 minutes) or `nearResetWeekHours` (weekly window, default 15 hours). The account stays until `nearResetCeilingPercent` (default 98%). Between the threshold and that ceiling it is kept (`stay-near-reset`): swapping now would only spend the headroom of another account that was not going to expire. The exit percentage is the larger of that ceiling and the threshold.
3. **Reset far.** The account leaves at the threshold (`thresholdPercent`, default 85%), to keep capacity in more than one account (`exit-threshold`).
4. **Absolute ceiling.** Any window of the active account at or above `ceilingPercent` (default 97%) is an exit, whatever the threshold says (`exit-ceiling` when the threshold alone would not have left yet, for example with a threshold of 100%). Outside a near reset it applies to every window; with a near reset the pin of rule 2 holds until its own ceiling. An exit at or above the ceiling is urgent (see below). With the defaults, an active account at 99.6% leaves for the best alternative on the very check that sees it, even right after another swap.
5. **Projection.** See the next section. If the projected usage reaches 100% minus `safetyMarginPercent` inside `projectionHorizonMinutes`, the account leaves early (`exit-projected`), even below the threshold or the ceiling.
6. **A resetting window is not enough if the other one is full.** With the 5 hour window at 95% resetting in 20 minutes and the weekly window at 92% resetting in days, the limiting window is the weekly one (it resets last), so the reset is far and the account leaves at the threshold.

### Urgent exits

An exit is urgent when the account is blocked, is at or above its exit percentage (the threshold, or the ceiling of a near reset) or the absolute ceiling, is projected to reach 100% (not just the margin) inside the horizon, would reach 100% within the imminent lead (see below), or when Claude Code has just reported a limit (`--limit-hit`, see below). An urgent exit skips the minimum interval between swaps (`minMinutesBetweenSwaps`), because being stranded on a full account costs more than swapping twice in a short time. It still respects a reservation by another holder, unless the account is blocked.

The **imminent lead** is `max(projectionHorizonMinutes, minRunwayMinutes)` (15 minutes with the defaults): an active account whose pessimistic time to 100% is at most that is about to run out, and the minimum interval does not hold a move off it. Only the minimum interval is lifted by this: whether the account leaves at all is still decided by the rules above, and the return to the preferred class (section 4) has its own check.

### Projection

For each window (5 hour and weekly) the history gives the points of the same period of the window (same reset time) within the last `projectionLookbackMinutes` (default 30). Three rates are computed, in percentage points per minute:

- short: the slope between the first and the last point of the last `projectionShortMinutes` (default 5);
- long: the slope between the first and the last point of the lookback;
- peak: the highest rate between a point and the latest earlier point at least `projectionMinSpanMinutes` before it (bursts).

A rate is only measured over a span of at least `projectionMinSpanMinutes` (default 2): percentages are whole numbers, so one tick between two points 30 seconds apart would read as 2 points per minute (or more) and trigger an urgent swap on noise. Points closer than the minimum span make no rate; a real sustained rise measured every minute is still seen within two measurements.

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

A reserved active account is kept (unless blocked), and the minimum interval between swaps (`minMinutesBetweenSwaps`, default 30) holds any exit that is not urgent. In practice that leaves the early exit by projection when the account would still have more than the imminent lead, a harvest, and a return to the preferred class that has time to wait.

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

1. **Harvest.** The weekly window resets within `harvestWeekHours` (default 15 hours) and at least `harvestMinSlackPercent` (default 5%) is left, both in the week and in the worst window.
2. **Below the threshold.**
3. **At or above the threshold.** It qualifies only if it is lighter than the active account by at least `minDestinationGainPercent` points (default 5), so with nobody below the threshold the accounts are used until all run out, but two accounts between 85% and 96% do not trade the slot back and forth for a point or two. With only such candidates the account stays (`no-lighter`) and the owner is told once per situation (`noGainKey` in `auto-state.json`).

**Emergency.** When the active account is blocked, a limit was just reported, it is at 99% or more, or it is projected to overflow before the next reading, the floor is relaxed: a destination needs only `emergencySlackPercent` (default 1) points of measured headroom in both windows (5 h and week still have to be measured, the login valid, the vault copy fresh), and the minimum gain does not apply, so the last drops of an account are used instead of waiting for a reset. The origin is left at or near 100%, so no swap goes back. When every account is spent the existing `wait` notice says when the first one returns, once.

Within each tier: the headroom that **expires first** goes first (earliest deadline first; an unknown expiry goes last), then the one with more headroom, then the preferred class (`preferClass`, default `work`), then the id.

Then the order is adjusted by capacity (next subsection). A swap waits (`wait`) only when the active account is blocked and no candidate qualifies. A non-blocked account with no better candidate stays where it is (`no-lighter`).

### Capacity and runway

Percentages of different plans are not the same number of tokens. An account at 20% of a small 5 hour window can have less room than an account at 40% of a window five times larger, so ordering by percentage and deadline alone can send fifteen parallel agents to an account that runs out in minutes. Each candidate therefore gets a **runway**: the minutes until its tightest window reaches 100% under the load the active account carries now, expressed in the candidate's own percentage points.

```
load        = pessimistic rate of the active account's window (pp/min, the projection's rate)
ratio       = points of the candidate that one point of the active account turns into
runway(w)   = (100 - effective percent of w) / (load(w) * ratio)      for the 5 hour window and the week
runway      = min over the windows, ignoring a window that resets before it would fill
```

A candidate with no usable load (the active account has no rising rate, no profile, no open sessions to justify the floor) has no estimate and the order is unchanged.

**Where the load comes from.** A flat account says nothing about the work the owner has open: an account stopped at the ceiling or blocked shows a rate of zero while agents wait to move. So the load is resolved per candidate, and the first source that applies wins:

1. `measured`: the active account's rising 5 hour rate (the projection's pessimistic rate), converted by the size ratio below.
2. `candidate-profile`: the candidate's own burn profile (p90, learned per account and kept in `usage-history.json`), accepted from 3 rising observations. It is the owner's typical pace on that account, already in the candidate's own points, so no ratio applies.
3. `active-profile`: the active account's profile, accepted from 2 observations (fewer than the 6 needed for a learned size ratio), converted by the size ratio.
4. `default-floor`: `unknownLoadPercentPerMinute` in `auto.json` (default 1.0 point per minute of the candidate's 5 hour window; 0 turns it off). It only applies while sessions are open (or could not be listed): with no open folders an idle account does not invent a risk, and the estimate stays unknown.

Weekly load is only ever the measured weekly rate. The decision, the message, the notification and `cca auto simulate` name the source ("estimated from its own recent burn (about 8 points per minute), it should last about 12 min") and never say "the current load" for an estimate, so a swap that rests on a profile or on the floor is not worded as a promise. The reason for the floor: on 9 December an account stopped at 97% had no rate, the destination was judged on a Pro window of five hours and the message said it would last 12 hours; it filled in 18 minutes with several agents running.

**The size ratio** is `weight(active) / weight(candidate)`, where a weight is the tokens in one percentage point of the 5 hour window. The first source that applies wins:

1. `capacityWeights` in `auto.json`, when both accounts have an entry (per account id, any positive number; only the ratio matters).
2. Learned: both accounts have a burn profile (see below) with at least 6 rising observations; the ratio is `p90(candidate) / p90(active)`, since the same work burns fewer points in a bigger window. It is kept between 0.1 and 10.
3. The plan label in the registry (`pro` 1, `team` and `enterprise` 1.25, `max` and `max5x` 5, `max20x` 20, `free` 0.5; matched ignoring case and punctuation). An unknown or missing label counts as 1, and an override on one side is used together with the other side's label.
4. Otherwise the two are assumed equal.

**The burn profile** of an account is learned from its measurement history: for every 5 hour measurement, the rate over the latest earlier measurement of the same window period that is at least 3 minutes older; the rising rates are the observations, and the profile keeps their peak, their 90th percentile and their count. It is recomputed whenever the history is recorded and stored in `usage-history.json` under `profiles` (optional, so files written before it existed still load); a profile older than 7 days is dropped. When the active account has no usable 5 hour rate (not enough history, stopped at the ceiling, or idle right after a swap), the profiles stand in for the load in the order above.

**Choosing.** Among the eligible destinations (the order of section 2, with the same eligibility as before):

- Those whose runway is at least `minRunwayMinutes` (default 15) or unknown keep the order above (tier, headroom that expires first, headroom, class, id). Those that would run out sooner come after them, longest runway first. The explanation names the ones that were passed over and how long each would last.
- If none lasts that long, the swap still goes to the longest runway, the explanation and the notification say so ("it will last about N min under the current load", or "..., estimated from its own recent burn" when the load is an estimate), and the decision is marked `followUpSoon` so that the next check is soon.
- A harvest target and a return-to-preferred target that would not last are not used: those moves are optional.

The decision carries each candidate's `runway` (minutes, limiting window, load, `loadSource`, ratio and its source) and the chosen one as `toRunway`; `cca auto simulate` prints them.

Example: fifteen agents on a Pro account at 91% (6 points per minute, 7.5 pessimistic). `personal` (Pro, 20%) would take 80 / 7.5 = about 11 min; `work-b` (Max, 40%) takes 60 / (7.5 / 5) = 40 min. `personal` comes first by deadline, but it is passed over and `work-b` receives the slot.

### Effective slack

Candidates are judged by what they can really spend, not by the worst window alone. `effective-slack.ts` computes
`min(five, weekInFive)` in 5 h points, where `five` is the 5 h leftover (plus a whole renewal when that window resets
within `fiveHourRenewalMinutes`, default 30) and `weekInFive` is the week leftover divided by `weekPerFiveHourPoint`
(default 0.15; learned per account from the history once it holds 10 points of 5 h rise). The minimum headroom
(`minCandidateSlackPercent`, `emergencySlackPercent`, the harvest minimum) is checked on the binding window's own percent;
the ranking uses the points as the tiebreak after the tier and the expiry. Goal: spend every account up to about 99%
before its reset without running the active one out; the active account still leaves at the threshold, and when it is
the last usable account it stays on it up to the ceiling. A 5 h leftover is not harvested with a swap there and back
(a 30 min gain does not pay for two swaps); only the week is.

Precision: `/usage` prints whole percents (checked on this machine), so 99% means 99.0 to 99.99 and exits at once (ceiling
97). Header and statusline sources keep the fraction and the projection uses it; nothing writes `meter-input` files by default.

## 3. Harvesting expiring headroom

The harvest and the burn below are the use of the week that is about to expire. One switch, `weekExpiryEnabled` (on by default), turns both off, and the window of each is a multiple of 5 hours with a default of 15; see section 12.

When the active account does not need to leave, and a candidate is in the harvest tier, and the active account is not itself harvesting (its own week does not reset within `harvestWeekHours`), the run swaps to that candidate (`harvest-expiring`). It respects the minimum interval and a reservation of the active account, and it is skipped when the harvested account would not last the minimum runway under the current load. The harvest is remembered in `auto-state.json`: the harvested account, the account it came from, and the reset of the harvested week.

The harvest ends by itself:

- When the leftover runs out. The harvested account has its reset near, so it keeps going to the ceiling (98%) or until the projection says it will overflow, then leaves by the normal destination order.
- When the harvested week resets. The run returns to the original account (`harvest-return`) if that account is still a candidate below the threshold. Otherwise the normal rule applies, the harvest stays recorded, and the return can happen on a later run.

There is no ping-pong: after a harvest the harvested account is either below the minimum leftover or in its new week (outside the horizon), and neither condition brings it back as a harvest. An out and back trip is two swaps, and the minimum interval applies to both.

### Burning an account whose week is about to reset

With `burnExpiring` on (the default), an active account whose week resets within `harvestWeekHours` (default 15 hours; both windows are described in section 12) and is below 100% is used up to its limit: what is left of that week disappears at the reset, so the threshold, the near-reset ceiling, the absolute ceiling, the projection and the minimum interval do not move it (`burn-expiring` when it is kept above the threshold). It leaves only when blocked (`exit-blocked`), and then goes to the best other account. When its 5 hour window reopens the run comes back to it (`harvest-expiring`): while this behaviour is on, that return does not need the account to last the minimum runway and is not held by the minimum interval, and an account in the harvest tier is tried before the others whatever its runway. This repeats until the week resets, after which the normal rules apply (`return-preferred` included). The swap is unattended and never asks anyone: the owner gets the usual information message.

It does not apply when the active account cannot be measured (a stale reading falls back to the rules above), nor when `burnExpiring` or the switch `weekExpiryEnabled` is off. Turn the burn alone off with `cca auto enable --no-burn-expiring` or `cca auto config --no-burn-expiring` (this one changes only that setting and never authorizes anything), with `CCA_AUTO_BURN_EXPIRING=0` (the variable wins over the file; `1` turns it on) or, for an agent, with the `cca_setting` MCP tool. The scheduled job only sees the variable if it was set when the schedule was installed. With the behaviour off, every decision is the same as before it existed.

## 4. Return to the preferred class

If the active account is not of the preferred class and an account of that class has its worst window at or below `thresholdPercent - returnMarginPercent` (default 70%), the run returns to it (`return-preferred`), but only if its headroom expires no later than the active account's headroom, and only if it would last at least `minRunwayMinutes` under the current load. Without the expiry condition, the return would undo the expiry order (and a harvest) half an hour later.

The minimum interval between swaps holds the return, except when the active account is about to run out (its time to 100% at the pessimistic rate is within the imminent lead): staying would strand it, so the return goes ahead at once. An active account at 43% rising 4 points per minute reaches 100% in about 11 minutes at the pessimistic rate, so 12 minutes after a swap it returns to a preferred-class account with room instead of logging "waiting".

## 5. Check interval and the schedule

The scheduler runs the job at a fixed interval (launchd `StartInterval` on macOS, a systemd timer on Linux; 60 seconds by default; `cca auto install-schedule --every <seconds>` changes it, minimum 30). Every run starts by reading `nextCheckAt` from `auto-state.json`. Before that time it exits at once, without measuring, deciding or logging. From that time on (with 10 seconds of slack for launchd jitter) it measures, decides and then writes the next `nextCheckAt`. The tick is therefore the shortest possible interval.

The next interval is a pure function of the active account's worst window, its exit percentage (the smaller of the exit percentage and the ceiling), its pessimistic rate and whether it is blocked. It is clamped between `checkMinSeconds` (default 10) and `checkMaxSeconds` (default 300, the idle ceiling). With the 85% threshold the scale is: below 60%, 5 minutes; 60 to 75%, 2 minutes; 75 to 85%, from 60 seconds down to `checkMinSeconds` as it nears the exit. A rising account is looked at often enough to leave six readings before it would reach the exit at its pessimistic rate. The interval counts from the start of a measurement, so the shortest real wait is the time a measurement takes (`measureLatencySeconds`, default 30, plus 2 seconds):

- blocked, at the exit, or at or above the ceiling: `checkMinSeconds`;
- the decision is to wait (no destination) and the first account's return is known (`comebackAt`): the seconds until that instant plus 5, clamped to the same range, so the check lands right after the account comes back. A return further away than `checkMaxSeconds` is approached in steps of `checkMaxSeconds`: the monitor never goes quiet while every account is blocked. With no known return: `checkMaxSeconds`;
- not evaluated (no measurement): one minute (a failing measurement is retried calmly, and escalated to the alarm after `unmeasuredSwapRounds` runs);
- otherwise, with `distance` the percentage points left until the exit: more than 25 points, `checkMaxSeconds`; 10 to 25 points, 120 seconds; below 10 points, `checkMinSeconds + (60 - checkMinSeconds) * distance / 10`. When the account is rising the result is capped at `distance / rate * 60 / 6` seconds (six readings before it would reach the exit).

**Projection to the threshold.** If at its pessimistic rate a window still below the exit reaches it before the next reading is in hand (the pace's wait plus one measurement), the account leaves now (`exit-projected`, urgent) instead of crossing the threshold between two readings. A window that resets before then does not count.

**Bursts and the measurement lock.** launchd fires once a minute, so a wait of 45 seconds or less is kept inside the process: the scheduled run stays and measures again by itself, for at most 10 minutes, then hands over to the next tick. It holds `auto-measure.lock` the whole time, so two measurements never overlap; a tick that finds the lock held exits at once. Forced runs (`--limit-hit`, `--fresh`) do not take the lock: a limit report must not wait for a burst.

**Active account first.** In a scheduled run the active account is measured every run. The other accounts are measured for real only when their numbers are older than `inactiveMeasureSeconds` (default 240, under the 5 minute cache); between those the cache answers, and a measurement that fails is not retried before then. `claude -p /usage` is still the only trusted live source: the statusline file counts only when it is under two minutes old, and no rate-limit header capture is written by anything in this install.

After a swap, or a refused or failed attempt, the next check is `checkMinSeconds` away.

Even before `nextCheckAt` a run becomes due when the files Claude Code keeps current (the statusline and rate-limit header files; no process is started and the usage command is not run) already show the active account blocked or at or above the ceiling. A limit that appears between two checks therefore does not wait for the next one.

**Heartbeat.** Every scheduled tick, including one that exits early, writes `lastTickAt` to `auto-state.json` (one small write, nothing measured). When the silence since the previous tick is longer than the larger of 10 minutes and 3 x `checkMaxSeconds` (15 minutes with the defaults), the first tick after it appends an `auto.gap` event (`gapSeconds`, `previousTickAt`) and a `gap:` line to `auto.log`, so a stretch without measurements leaves a trace. `cca auto status` prints the age of the last tick, the next check and the last real measurement, and warns while the monitor is silent beyond that limit (`--json` for a stable form).

**Accounts that cannot be measured live.** The usage command only runs for accounts `claude` can open without a swap. An account parked in the vault with no folder is read from the cache (5 minute TTL), the statusline and the rate-limit header files. When none of them has a current reading, the decision falls back to the latest measurement in `usage-history.json` (up to 6 hours): usage does not drop before a reset and a window whose reset has passed counts as zero, so an old reading either still holds or has become better. A blocked parked account therefore becomes a candidate on the first check after its reset, and a candidate with plenty of headroom is not ignored because its cache entry expired.

**Measurement cache.** The usage cache has a 5 minute TTL, which would make an interval shorter than that pointless. A due scheduled run therefore measures again, ignoring the cache, but never twice within `minMeasureSeconds` (default 5): a due run closer than that to the last real measurement (`lastMeasuredAt`) reuses the cache. Runs that are not scheduled (`cca auto --apply --unattended` by hand) keep using the cache, and `--fresh` or `--limit-hit` always measure.

**Trade-off.** A short interval reacts faster but runs `claude -p /usage` for every measurable account more often (each is a short process that does not use the model) and writes the history, the cache and the state more often. The adaptive policy spends that cost only when an account is near an exit or rising fast, and falls back to one measurement every 5 minutes when everything is calm. If the usage source is a concern, raise `--check-min-seconds`, `--min-measure-seconds` or `--every`; if reaction time matters more, lower them.

## 6. Limit reports

Claude Code can report a limit as soon as a response fails. `scripts/on-limit-hook.sh` runs `cca auto --apply --unattended --limit-hit` in the background from a `StopFailure` hook. `--limit-hit` ignores the adaptive wait (it is not subject to `nextCheckAt`, even combined with `--scheduled`), measures again ignoring the cache, and makes any exit urgent, so it skips the minimum interval between swaps. If the measurement shows the active account blocked, or an exit applies (threshold, ceiling, projection), it swaps to the best alternative with headroom; otherwise it does nothing.

### Waking stopped sessions

A swap changes the login, but the Claude Code sessions that the limit stopped stay stopped. The same hook therefore calls `cca wake record` with the event JSON on stdin (not debounced: each failing session is a different session; it runs in the background and the hook exits 0 whatever happens). Only `session_id`, `cwd`, `transcript_path` and a short error kind are read, each one optional; without a session id nothing is written. The entry (`stalled-sessions.json`, mode 0600) also holds the pid of the `claude` process (found by walking up from the hook's parent), the account active at that moment and the time, and nothing from the conversation.

An auto run calls the wake code once after every committed swap, and when the decision is `active-within-limit` while eligible sessions exist (the active account is back within its limit and some session stopped on an earlier account). It is the same code as `cca wake run`: a session is eligible when it was not woken yet and its recorded account differs from the active one (`--force` drops the second condition). One wake run at a time (`wake-run.lock`, the same `RunLock` as the swap delivery), at most `wake.maxSessions` sessions per run, each session woken once. A failed wake is a `wake.run` event with `action: "failed"` and never undoes the swap.

`wake.mode` in `auto.json`: `notify` sends one message listing the sessions (folder name and age) and asking for "continue"; `resume` also starts `claude --resume <id> -p "<wake.prompt>"` for sessions whose process is gone; `off` does nothing. A session that is still open, or whose pid is unknown, is only notified: resuming it from a second process would corrupt the conversation, and `cca` has no way to type into the terminal that owns it. Known limit: a session that stopped on the account that is still active (the account itself reset, no swap) is not picked by the automatic wake, because nothing says its stop was caused by the limit; `cca wake run --force` takes it.

### Every account spent

When the active account is blocked or at 99% and no account has headroom (the decision used to be only "wait"), the slot moves to the account that returns first and one message names it and the return time. The next runs stay quiet about it (the situation key is saved with the swap), and as soon as an account has a measured reading with headroom the normal rules take over: the slot moves there, or stays if it already is the one. The reason is `all-spent`, an urgent exit, and it does nothing when the active account is itself the first to return, when no return time is known, or when `moveToFirstReturn` is `false` in `auto.json` (default `true`; the switch brings back the old behaviour of only waiting).

**The job never stops measuring while everything is spent.** While `exhaustedSince` in `auto-state.json` is set, the accounts that are not active are measured at least every 60 seconds (instead of `inactiveMeasureSeconds`), and the wait is still the seconds to the first known return plus 5, clamped to `checkMinSeconds`..`checkMaxSeconds`: never longer than `checkMaxSeconds`, shorter as the reset gets close.

**The recovery alarm.** On the first run in which an account has headroom again (a swap to it, or the active account within its limit again), cca sends ONE alarm through `raiseAlarm` (the assistant's session `alarmSessionId`, else a report to the owner). It lists the Claude Code sessions that stopped on the limit since the spent period began (at most 8, one hour of lookback before it began): id, folder name, the time they stopped, the last action and the command to resume (`cd '<folder>' && claude --resume <id>`). The last action is only the name of the last tool and, for file tools, the bare file name (never the path, a command, a message or a tool result; names that look like secrets are hidden), or "waiting for the model's answer". cca does not wake anything for this alarm: the sessions it lists are marked as already told, so the generic wake below does not repeat the message; with `wake.mode` `resume` the owner chose to resume, and that wake still runs after the alarm. The alarm is remembered (`exhaustedSince` cleared) only after it went out; a failed delivery is retried on the next run.

### Deterministic overflow signals

A limit that appears is detected from what Claude Code writes, with no model in the loop. Already covered: the `StopFailure` hook (429, `rate_limit`, "usage limit") and `cca limit-hit`, which measure at once and make the exit urgent; and the header files (`meter-input/<id>.txt`: `anthropic-ratelimit-unified-status: rejected`, or utilization at 1.0), which make a run due before `nextCheckAt` when they show the active account blocked or at the ceiling. The header file only exists when an external tool writes it; cca does not create it. The gap closed here is the session transcripts: every scheduled tick looks (a directory listing, a `stat` per file and the last 32 KB of the files changed in the last 10 minutes, at most 200) for a `rate_limit_event` with status `rejected` or an API error record (`rate_limit_error` or status 429) newer than the previous look. A hit records the session as stopped (account: the active one, error `rate_limit`), makes the tick due at once and measures with `--limit-hit` semantics, so a blocked active account becomes an immediate swap. The rejection sticks in `auto-state.json` (`observedRejections`) until that window's reset: the account counts as blocked even when `/usage` still shows headroom, so a stale reading cannot heal the vault copy and put the slot back on it. The hold drops when the reset passes, or when a later reading shows that same window's reset moved forward. A transcript does not name the account, so the hold is pinned to whichever account was active when the record was seen. Only the default folder `~/.claude/projects` is read (accounts with their own folder keep their transcripts elsewhere).

## 7. Explanation

Every decision comes with a sentence stating the reason and the numbers (written to `auto.log` and to the `message` of the event), the exit plan (`plan`, with the ceiling, the projected percentage, the rate and the minutes to the limit) and the destination ranking (`ranking`) with each candidate's headroom and expiry. `cca auto simulate` shows this for the current state without swapping, measuring or writing anything. It reads the last stored measurements, with their age, and prints the action and reason, the exit plan, the destination ranking and the excluded accounts with the reason. Use `--json` for a stable machine readable form, and `--with key=value` (repeatable) to see what the decision would be with a setting changed, as if it were saved: the values are checked like `settings set` and nothing is written. The history of what the monitor decided is `cca auto decisions`, newest first, and `cca auto status` shows the mode, the last decision, the week windows and any notice. The codes are listed in `docs/APP-PROTOCOL.md`.

Every decision also carries `rejected`, a list of `{accountId, reason}` with a short stable code for each account that was not chosen: `blocked-until <ISO>` (bare `blocked` when the return is unknown), `not-measured`, `vault-obsolete`, `folder-policy`, `folders-unknown`, `reserved`, `below-min-slack`, `same-real-account`, `not-in-vault`, `excluded-by-owner`, `five-hour-window-above-threshold`, `week-window-above-threshold`, `projected-short-runway` and, when a swap happens, `lower-ranked` for the eligible accounts that ranked below the destination. The `auto.decision` event stores the list, and the messages of `wait` and `no-lighter` name each account and why (`Not chosen: work-b (blocked until 22:10), ...`). They never carry an email.

### Synthetic scenarios

`cca auto simulate --scenario <name>` runs fictional accounts (`work-a` active, `work-b`, `personal`) through the same decision with the parameters of `auto.json`, and prints the synthetic measurements, the three rates, the projection, the decision and the lead time. It reads `auto.json` and nothing else. The scenarios with the default parameters:

| Scenario          | Setup                                                                                    | Result                                                                                                                                        |
| ----------------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `parallel-agents` | five agents; 5 h window 55% to 70% in 5 minutes (3 points/min), last swap 20 minutes ago | rate 3.75/min (3 times 1.25), 107.5% in 10 minutes, 100% in about 8 minutes: swaps to `work-b` (`exit-projected`), 8 minutes before the limit |
| `near-ceiling`    | 5 h window at 99.6%, reset far, last swap 2 minutes ago                                  | swaps to `work-b` (`exit-threshold`, urgent: the minimum interval does not hold it)                                                           |
| `blocked`         | blocked at 100%, last swap 1 minute ago                                                  | swaps to `work-b` at once (`exit-blocked`)                                                                                                    |

Eleven more scenarios play out over simulated minutes (the first decision is at minute 0, one more per minute, except the scheduled one); the output lists each minute with the percentages, the decision, whether the swap committed, and the runway of each candidate:

| Scenario                            | Setup                                                                                                                                                                                 | Result                                                                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `incident-90-to-100`                | fifteen agents on a Pro account, 90% rising 2 points per minute, last swap 40 minutes ago; the swap is not committed for the first five minutes                                       | swap decision at minute 0 (`exit-threshold`), repeated each minute while it does not commit; at minute 5 the account is at 100% and the decision is `exit-blocked`                                                                                           |
| `pro-exhausting`                    | 91%, 6 points per minute; `personal` (Pro, 20%) is emptiest and expires first, `work-b` (Max, 40%) has a window five times larger                                                     | `personal` would last about 11 min and is passed over; swaps to `work-b` (about 40 min)                                                                                                                                                                      |
| `incident-all-blocked-then-restore` | four accounts, all blocked at 100%; `work-b` returns in 10 min 15 s; a scheduled timeline (decisions on launchd ticks, next check from `checkIntervalAfter`)                          | waits at minutes 0, 5 and 10 (checks never more than 300 s apart, the last cut to the return), then swaps to `work-b` (`exit-blocked`) at minute 11, less than a minute after the reset. Reproduces 09/12, 22:00-22:11                                       |
| `candidate-ignored-before-block`    | 92% of the 5 h window, 3 points per minute, reset far; `work-b` has 33% of the week and 1% of the window; `work-c` blocked, `personal` small                                          | swaps to `work-b` (`exit-threshold`) at minute 0, before the block; `rejected` lists `work-c` (`blocked-until ...`) and `personal` (`projected-short-runway`)                                                                                                |
| `rising-43`                         | the active account is not of the preferred class, at 43% rising 4 points per minute, 12 minutes after a swap; a preferred-class account is at 15%                                     | swaps to `work-b` (`return-preferred`) at once instead of waiting for the minimum interval                                                                                                                                                                   |
| `burn-expiring`                     | `personal` (Pro) active at 88% of the week resetting in 2.5 h, 5 h window 7% resetting in 90 min, heavy load; `work-a` and `work-b` have room                                         | stays on `personal` (`burn-expiring`) until its 5 h window blocks, swaps to `work-b` (`exit-blocked`), returns to `personal` when the window reopens (`harvest-expiring`), and after the weekly reset the normal rule moves to `work-a` (`return-preferred`) |
| `pro-burst-after-swap`              | `work-a` (Max) stopped at 97% (week 93%, 5 h reset in 30 min) with twelve agents open; `personal` (Pro, 0%, own profile about 8 points per minute); `work-b` (Max, 5 h 20%, week 70%) | `personal` would last about 13 min from its own burn and is passed over; swaps to `work-b` (about 1 h, estimated from the 1 point per minute floor)                                                                                                          |
| `priority-hold`                     | `work-b` holds a priority and sits at 92%; the default would leave at the 85% threshold                                                                                               | every minute is a `keep` (`priority-hold`); nothing is swapped                                                                                                                                                                                               |
| `priority-relay`                    | the 5 h window of the priority account is full, with the deadline and the week left                                                                                                   | the default swaps to another account (`exit-blocked`) and the priority waits to come back                                                                                                                                                                    |
| `priority-return`                   | the slot is on another account while the priority relays; the window of the priority account reopens at minute 6                                                                      | at minute 6 the slot goes back to the priority account (`priority-return`), without the minimum interval, and from minute 7 it is held again                                                                                                                 |
| `priority-week-exhausted`           | the week of the priority account is used up                                                                                                                                           | the priority ends at once and the default leaves the account                                                                                                                                                                                                 |
| `priority-expired`                  | the deadline comes at minute 6 with the account above the threshold                                                                                                                   | held until then; at minute 6 the priority ends and the default leaves in the same evaluation (`exit-threshold`)                                                                                                                                              |

`cca auto simulate --scenario` accepts an injectable swap outcome in code (`runScenario(name, config, now, outcome)` with `outcome(decision, minute)` returning whether it committed), so a higher-level test can model refusals.

Without the projection, the `parallel-agents` account would leave only at 90%, about 7 minutes later at 3 points per minute and about 3 minutes before the limit.

## 8. Unchanged behaviour

Minimum interval between swaps (except for urgent exits), reservations, the folder policy, stale vault copies, "never swap to an unmeasured account", the single "no candidate" notification, and the refusal to swap right after a write to the default login. A swap that is not urgent and is refused for a recent write is retried in the same run (up to 4 attempts, 15 seconds apart) and, if all fail, repeated on the next run. An urgent swap is delivered persistently, as described in the next section.

## 9. Swap delivery: persistence and single-flight

Deciding to leave an account is only half of it: the swap has to be delivered. With many Claude Code processes running, the default login is rewritten every few seconds (each process refreshes its token on its own schedule), so a swap that refuses whenever the login was written in the last 10 seconds can be refused again and again while the account fills up, and a swap that is simply retried by every process that notices the problem turns into a storm of attempts that block each other. Two rules prevent both.

### Urgent swaps are persistent

A swap is **urgent** when the exit reason is `exit-blocked`, `exit-ceiling`, `exit-projected` or `exit-threshold` (the active account is blocked, at or above the ceiling, projected to run out, or at or above the threshold). Any other swap (`return-preferred`, `harvest-expiring`, `harvest-return`) and every manual `cca swap` is not urgent.

- **It cannot be given up until the next run.** The process that delivers an urgent swap stays alive and retries until the swap commits or `swapPersistMinutes` (default 5) pass. The wait between attempts starts at `swapRetryInitialMs` (2 s) and grows by half each time up to `swapRetryMaxMs` (5 s): 2, 3, 4.5, 5, 5... seconds. There is no random jitter; the waits are the same every time, which keeps runs reproducible. With `swapPersistMinutes` set to 0 an urgent swap behaves like a non-urgent one.
- **It defers the minimum.** The recent-write guard exists to avoid overwriting a token that Claude Code has just refreshed. An urgent swap uses a much shorter window, `urgentRecentWriteMs` (2 s), and relies on the other protections: the exclusive swap lock, the atomic writes, and the checks around the write. A non-urgent or manual swap keeps the strict 10 s window (`--recent-window-ms` on `cca swap` and `cca auto`; when it is smaller than the urgent window, the smaller one applies).
- **A swap lock that is busy is queued, not refused.** While delivering an urgent swap each attempt waits up to 3 s for the swap lock, polling every 100 ms, instead of failing at once with "another swap is in progress". Manual swaps can ask for the same with `cca swap <id> --wait <seconds>` (default 0: refuse at once).
- **What is retried.** A refusal for a recent write, a busy lock, and a swap that rolled back because the check after the write found the slot overwritten by another process (at most 3 times). Everything else (a stored account that disagrees with the state, an incoherent slot, a failed restore) is not retried, because waiting does not fix it.
- **The run stops pushing when it is no longer needed.** Before each retry it reads the state: if the active account is no longer the one the decision left (another process or a manual swap acted), it stops.

The checks around the write, so that the short window does not make the swap unsafe:

1. Backup of the slot item and the `oauthAccount` block in the vault, before anything is written.
2. Just before the credential is written the slot is read once more. If Claude Code refreshed the outgoing account's token after the backup, the newer credential replaces the backup copy and the vault copy of the outgoing account, so neither the restore nor a later swap back uses a spent refresh token. If the identity changed meanwhile (a switch made outside `cca`), the swap stops without writing.
3. After the credential and identity are written they are read back and compared with what was written. If something else overwrote the slot in between, that is detected and the previous state is restored (and, for an urgent swap, the swap is retried). Before restoring, the slot is read: if it holds a valid credential that is neither the incoming account's nor the one in the backup, it is a newer token of the outgoing account (Claude Code refreshed it after the backup). That newer credential is what gets restored, together with the outgoing account's original identity; it also replaces the backup copy and the vault copy of the outgoing account. Restoring the older backup over it would spend the refresh token and log the outgoing account out. If the slot holds the backup credential, an invalid value or nothing, the backup is restored as is.
4. Pruning old backups after the commit is best effort. A failure there is recorded as a warning in the swap messages and journal and never rolls back a swap that already committed.

**Residual race.** `cca` cannot take Claude Code's own lock (its path is not known), so a Claude Code process that read the old credential before the swap and writes its refreshed token after the verification can still put the outgoing account's token next to the new identity. The window is the time between the last read of the verification and the end of the swap, a few milliseconds, instead of the 10 s the strict guard tried to cover and could not. It is acceptable because the consequence is bounded and self-correcting: Claude Code's next request fails authentication or sees the other account, it refreshes or reads the slot again, and the next run of the swap (which compares the hash of the credential and the identity against the state) reconciles it. The alternative, refusing for 10 s after every write, leaves sessions on an exhausted account for minutes, which costs far more. The invariants do not change: credential and identity are swapped together, the backup is written before any write, a failure restores it, and no secret reaches a log.

### One swap at a time across processes

Scheduled runs, the limit hook and manual `cca auto --apply` can all notice the same problem at the same moment (when an account fills up, every session that fails fires the hook). A **run lock** (`auto-run.lock` in the `cca` state folder; the pid, a random token, the start time and a label of the holder) makes the delivery single-flight:

- The process that creates the file holds it while it delivers the swap. The file is published atomically (written to a temporary file and hard-linked into place), so it never exists empty or half written; an unreadable lock file counts as stale only when it is older than 5 seconds.
- A process that does not win the lock **does not try again by itself**. It waits (polling every 250 ms, at most `runLockWaitSeconds`, default 30) for the holder to finish, then reads the state: if the active account is no longer the one it meant to leave, the swap already happened and its decision is a no-op (`run-lock-superseded`); otherwise it takes over and delivers it. If the holder is still working when the wait ends the process leaves it to the holder (`run-lock-busy`); the next scheduled tick does not stack, because the holder is still alive and still holds the lock.
- A lock whose process is dead, or which is older than `swapPersistMinutes` plus two minutes, is stale and is taken over. Creation, takeover and release go through one atomic gate, so nobody can create a lock while a stale one is being removed and two holders never coexist.
- The swap lock (`swap.lock`) still serialises the swap itself, including manual swaps, which do not take the run lock.
- `scripts/on-limit-hook.sh` skips launching a new process when one was launched in the last 3 seconds (`CCA_HOOK_DEBOUNCE_SECONDS`); this only saves processes, the lock is what guarantees one swap at a time.

### Events and notification

Every `auto.decision`, `auto.swap` and `auto.notify` event, every swap journal and every line of `auto.log` has an `origin` (`scheduled`, `limit-hook`, `manual-auto`, `manual-swap`, `client` or `external`; `client` is `cca limit-hit`, called by an external program), so it can be shown afterwards who triggered a swap. `cca swap-log` prints it. A switch that `cca` did not perform (a `/login`, the VS Code extension) is detected when the next run syncs with the slot and becomes an `auto.swap` event with `action: "detected"` and `origin: "external"`; it has no journal.

Each attempt is an `auto.swap` event whose `reason` is a stable code: `swap-committed`, `swap-refused-recent-write`, `swap-refused-lock-busy`, `swap-rolled-back-overwritten`, `swap-rolled-back`, `swap-restore-failed`, `swap-refused`, `swap-noop`, `swap-deadline`, and for the run lock `run-lock-wait`, `run-lock-busy`, `run-lock-superseded`. To avoid flooding, an attempt gets an event and a log line only if it is one of the first three, every tenth after that, or the last; a storm of 60 attempts writes about 10 events.

A notification is sent (once, through the same notifier as the other notices; a failure to send never blocks anything):

- when an urgent swap commits after `swapSlowNotifySeconds` (default 30) or more: the usual "swapped" message gets one more sentence with the time and the number of attempts;
- when an urgent swap reaches its deadline without committing: a message that names the accounts, says the account may be at its limit, and gives the manual command. It is sent once per pair of accounts, not on every run; a later run that commits clears the record.

## 10. The local router

The optional local router (`cca router`, see the README) is not part of the decision. It forwards Claude Code traffic to Anthropic untouched, and when Anthropic answers `429` because a plan limit was reached it does two things: it passes that response to the client intact, and it records what it found in `router.log`. Two properties matter for swapping:

- **Attribution.** The router remembers which account was active when the request **left**. A `429` that comes back later belongs to that account, even if a swap has since put another account in the default slot. The capacity check then marks only the sending account as blocked and judges the account now in the slot by its measured state. Charging the limit to the wrong account would make a healthy account look exhausted.
- **Same rule as auto-swap.** "Does any other account have headroom?" is answered by running the unattended decision (`decideUnattended`) over the state on disk, read-only: same thresholds, folder policy, reservations and `auto.json`. The recorded reason is `plan-limit-slack-available`, `plan-limit-no-slack-passthrough` or `plan-limit-undecidable`.

The swap itself is still decided and executed by auto-swap (the scheduled run and the instant run that Claude Code's limit hook starts). The router only passes the `429` through and leaves a decision record that explains what the state looked like at that moment.

## 11. Balance mode (opt-in)

Balance mode keeps the accounts at a similar load, with room left in both windows, instead of using one account up to the threshold and then the next. It is an alternative to the decision above, not a replacement: the standard decision stays the default and nothing changes unless balance is chosen. It is chosen in two ways: the setting `autoMode` (`cca settings set autoMode balance`, kept in `auto-modes.json`; section 13), or, for one process, the environment variable `CCA_AUTO_MODE=balance`, which wins over the file (any other value, an empty one or no variable leaves the file to decide). The scheduled jobs only see the variable if it was set when the schedule was installed (`cca auto install-schedule`, `cca router install`). The code is `src/auto/balance-decision.ts` (`decideBalanced`): a pure function with the same input and the same output as `decideUnattended`.

It works in three layers that never contradict each other:

1. **Hard limits (unchanged).** The standard decision runs first, with the same threshold, ceiling, projection, blocked rule, unmeasured-account rule, folder policy, reservations and runway. Whenever it says to leave (`exit-threshold`, `exit-ceiling`, `exit-projected`, `exit-blocked`), balance still leaves, but the slot goes to the account with the lowest pressure instead of the first in the standard order.
2. **The week about to expire (when on).** The burn and the harvest of section 3 are untouched: an account whose week resets within `harvestWeekHours` and has room is used first and is not part of the balance, and the active account in that state is never pulled away. Balance works on the other accounts. With the burn and the harvest off (the switch `weekExpiryEnabled` off) there is no expiry layer; with only `burnExpiring` off, the harvest still applies.
3. **Balance.** When nothing above forces a move, the slot goes to the account with the lowest pressure once the active one is `spreadPoints` heavier and above `floorPercent`, at most once per minimum interval, never from a reserved account, and never to an account the standard decision would not accept (blocked, not measured, stale vault copy, folder policy, short runway, below the minimum headroom).

**Pressure** of an account is the tighter of its two windows, with the week counted `weekWeight` times: `max(5 h %, weekWeight x week %)`; a blocked account is 100. `pressureMode: mean` uses the mean of the two instead. The return to the preferred class (section 4) is off in balance mode, because it would pull load back onto one class; the class still breaks ties.

| Parameter                | Default          | Meaning                                                                                        |
| ------------------------ | ---------------- | ---------------------------------------------------------------------------------------------- |
| `spreadPoints`           | 25               | how many points heavier than the lightest account the active one must be before the slot moves |
| `floorPercent`           | 15               | below this pressure the active account is never left for balance                               |
| `weekWeight`             | 1.5              | how much a point of the week counts against a point of the 5 h window                          |
| `pressureMode`           | `max`            | `max` or `mean` of the two windows                                                             |
| `minMinutesBetweenSwaps` | `auto.json` (30) | minimum interval between two swaps                                                             |
| `weekExpiryEnabled`      | on               | whether the expiry layer is active                                                             |

These defaults were calibrated on synthetic loads with the simulator in `tools/sim` (see `tools/sim/CALIBRATION.md`). `spreadPoints`, `floorPercent` and `weekWeight` are saved in `auto-modes.json` as `balance.spreadPoints`, `balance.floorPercent` and `balance.weekWeight` and changed with `settings set`; the pressure mode and the interval are not saved there (the interval is `minMinutesBetweenSwaps` of `auto.json`). They are not fields of `auto.json`, which an older `cca` rejects when it has fields it does not know. In balance mode the rule of respecting a manual swap (section 13) also holds the balance move. A balance move is not urgent: it waits for the minimum interval, and its reason is `balance-spread`.

Limits. A swap costs context (the new account reads the conversation again), so balancing more tightly means more swaps; the margin and the interval are the dial. Open sessions keep working on the account they started with until the swap reaches them. Readings can be minutes old, so pressure is a little behind; the projection and the ceiling of layer 1 are the safety net, not balance. Balance cannot create capacity: when the load is above what the accounts hold together, every account fills and the hard limits decide.

## 12. The week that is about to expire

Capacity of a week that is not used before it renews is lost. Two rules go after it, and one switch turns both on and off:

- **Burn** (section 3): the active account whose week renews within `harvestWeekHours` and is below 100% is used up to its limit, ignoring the threshold, the near-reset ceiling, the absolute ceiling, the projection and the minimum interval.
- **Harvest** (sections 2 and 3): another account in the same situation goes first in the destination order, and the run comes back when the harvested week renews.

The switch is `weekExpiryEnabled` (on by default, in `auto-modes.json`). With it off there is no burn and no harvest, and the accounts are ordered the common way, whatever the windows say. It applies in every mode: the default, balance and notify-only. The windows keep their saved value while the switch is off. `burnExpiring` (section 3) is a narrower switch: it turns off only the burn, and the harvest goes on.

### The two windows

| Field                | What it does                                                                                                                                                                                                 | Depends on the switch |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- |
| `harvestWeekHours`   | An account whose week renews within this many hours is used to the end when it is the active one, and goes first when it is another one.                                                                     | Yes                   |
| `nearResetWeekHours` | Only when the week is the window that limits the active account: above the threshold it stays until `nearResetCeilingPercent` (98%), because what is missing comes back. It does not change the destination. | No                    |

Both are whole hours before the weekly renewal, in steps of 5: 5, 10, 15, 20 and so on. The minimum is 5, 0 is not allowed (to not use the week, turn the switch off) and there is no maximum. A week has 168 hours, so a window above that means "always". The default of both is 15 h; it used to be 12 h. One step is one full 5 hour window: a window of 15 h holds three of them, which is what it takes to spend the leftover of a week before it renews. The "5 hour window resets within 45 minutes" part of the near-reset rule (`nearResetFiveHourMinutes`) is a separate field and did not change.

The burn comes before the 98% band: with both windows at 15 h and the switch on, an account in the window is spent to its limit, and the band only acts when the switch or `burnExpiring` is off, or when `nearResetWeekHours` is larger than `harvestWeekHours`. Several accounts in the window are used in the order of their renewal, soonest first.

`settings set`, `cca auto enable` and `cca auto config` refuse a window that is not allowed: 0 ("use a window of 5 h or more; to not use it, turn the switch off"), a value that is not a multiple of 5 ("use multiples of 5") and a value below 5 (the message gives the minimum). A value that is not allowed in a saved `auto.json` (0, 13, text, a negative number) never stops the monitor: it is read as 15, the file is left alone until you save, and `cca auto config` and `cca auto status` show a `week-window-invalid` notice. A `harvestWeekHours` of 0, which used to mean "never", is read as the switch off with a window of 15. In `nearResetWeekHours`, which has no switch, 0 is read as 15.

### From 12 h to 15 h

Someone who changed nothing gets the burn and the harvest 3 hours earlier, once the new version runs: the window grows from 7.1% to 8.9% of the 168 hour week. The price is more going back and forth between accounts, and more cases of an account taken to its block, which interrupts the sessions open on it when its 5 hour window runs out.

On the first run of the monitor, a `harvestWeekHours` or a `nearResetWeekHours` saved as exactly 12 becomes 15, each field on its own. It is done under the lock of `auto.json`, once: the marker `week-window-15` goes into `auto-modes.json`, the event `config.migrated` is written and one notice says "The week windows changed from 12 h to 15 h". A field saved as 10, 20 or any other allowed value is kept. Without a usable `auto.json` nothing is done and no marker is written, so a file that appears later is still migrated. Commands that only read never migrate.

12 h is not allowed any more. To keep a window smaller than 15 h, set 10 (or 5) after the migration; 10 h is the allowed value closest to 12 h. Setting 12 by hand is refused with "use multiples of 5".

`cca auto simulate --with harvestWeekHours=10 --with weekExpiryEnabled=false` shows what a window or the switch would decide now, without saving anything.

## 13. Modes

The decision has a base mode, set with `autoMode` in `auto-modes.json`, and one variant that applies on top of any mode.

- **Default** (`default`). The decision of sections 1 to 8. It is what runs when nothing is configured.
- **Balance** (`balance`). The decision of section 11, selectable now with `cca settings set autoMode balance`. The values are the calibrated ones: `balance.spreadPoints` 25, `balance.floorPercent` 15, `balance.weekWeight` 1.5, pressure by the maximum of the two windows, and the minimum interval of `auto.json` (30 minutes by default). The first three can be changed with `settings set`; the pressure mode is fixed, and the interval is `minMinutesBetweenSwaps` of `auto.json`. The environment variable `CCA_AUTO_MODE=balance` still overrides the file for the process that reads it.
- **Notify only** (`notifyOnly`, off by default). The decision is made as always and written to `events.jsonl` with `applied: false`, but the swap is not done: the owner gets one notice with where the slot would go and why ("Would swap to ..., but notify-only is on, so nothing was swapped."). The same decision is not told twice in a row; a different one is. It applies to every mode and to the swaps of the week that is about to expire, and to the swaps a priority would make on its own. It does not hold what the owner asks for: `cca swap` and `cca priority start` swap. A guard pause keeps its own behaviour. `auto status` shows the mode `notify-only`.

### Respect my manual swap

`respectManualMinutes` (a whole number, 0 by default, which is off). When it is above 0, the swap the owner made by hand is not undone by the schedule for that many minutes. A swap counts as the owner's when its journal origin is `manual-swap` (the terminal) or `app` (the app's window), and it must be the newest committed swap: a later automatic swap means the owner's choice is no longer the one in the slot.

Within the time, every move that can wait is held and reported as a `keep` with the reason `manual-swap-respected`: the exit by threshold, the exit by an early projection, the return to the preferred class, the harvest and its return, and the balance move. Never held, because they cannot wait: a blocked account, the absolute ceiling, a projection that overflows or that is about to run out, and a limit just reported.

The rule exists because the exit by threshold is urgent for delivery: it is not held by the minimum interval between swaps, so the interval cannot protect a swap made by hand. Without this rule a swap made to an account above the threshold can be undone by the next scheduled check, seconds later. The message says how long ago the owner swapped and how many minutes are left, and quotes what was held.

### Excluded accounts

`cca account set-auto-swap <id> off` marks an account as one that is never chosen as an automatic destination. `on` clears it. It is a narrowing, so it asks nothing. The account is listed in `rejected` with `excluded-by-owner` and it is left out wherever `cca` chooses an account by itself: the scheduled run, the manual `cca auto`, the choice service, the verdict of the router and the MCP tools (`cca_swap` refuses it when an agent names it, and `cca_recommend` does not offer it). It remains usable by hand and by a priority, and if it is the active account nothing changes. `cca status --json` lists `excludedFromAuto` (always a boolean) on each account.

The list is kept in `auto-modes.json`, not in the account registry: the registry is strict, so an extra field there would make an older `cca` reject the whole file.

## 14. Priority

A priority keeps one account in the slot until a deadline, over the normal rule. It is for the moment you want a specific account for the next hours: a long task that should not be moved, an account you want to spend first.

```sh
cca priority start work-b --for 05:00 [--stop-at 100]
cca priority status
cca priority extend --by 01:00
cca priority stop
```

The duration is `hh:mm` from now, from 00:15 to 72:00. The deadline is stored as an absolute instant. A priority needs unattended swapping to be on (`cca auto enable`): without it `start` is refused with `not-authorized`, because the priority is carried out by the unattended run, which is also the only thing that moves the slot for it. If swapping is turned off later, nothing moves the slot and the deadline goes on. One priority at a time: starting another replaces the first and says so.

`start` swaps the account in at once, under the folder policy and the reservations, and records the priority only after the swap worked. If something prevents it from entering (swapping paused by the guard, the folder policy for an open folder, a reservation), the priority is recorded as waiting instead of being refused, and the confirmation says so.

### What it does

| Situation                                                                 | What happens                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The account is in the slot and its 5 hour window has room                 | Held (`priority-hold`, phase `holding`). The threshold, the near-reset rule, the ceiling, the projection, the minimum interval, the burn, the harvest and the return to the preferred class do not move it.                            |
| Its 5 hour window is full (blocked, or at `--stop-at` percent or more)    | Relay (phase `relaying`). The normal rule uses another account, preferring the one whose week is about to expire. `relayingTo` and `returnAt` say where the slot is and when the window reopens, when known.                           |
| The window reopens                                                        | Return (`priority-return`). The slot goes back to the priority account at once, if nothing prevents it. This repeats until the deadline.                                                                                               |
| Its week is used up (99% or more)                                         | The priority ends (`week-exhausted`) and the owner is told: the account cannot come back before the weekly renewal.                                                                                                                    |
| The deadline passes                                                       | The priority ends (`expired`), the owner is told, and the normal rule decides from where the slot is, in the same evaluation. If the account is above the threshold it can leave right then.                                           |
| Its login stops working (no vault copy, or the folder is another account) | The priority ends (`login-invalid`) and the owner is told to sign in again. If the account was removed, it ends with `account-removed`.                                                                                                |
| Another priority is started                                               | The first ends with `replaced`.                                                                                                                                                                                                        |
| A folder policy, a reservation or the guard prevents it from entering     | Waiting (phase `waiting`, `waiting.kind` `folder`, `reserved` or `guard`). The hard limits win. When the obstacle goes away the account enters (`priority-enter`). A folder obstacle is also reported as `priority-blocked-by-folder`. |
| The account cannot be measured                                            | Nothing is decided blindly: if it is in the slot it stays, unless the normal rule itself gives up an account it cannot measure.                                                                                                        |
| You swap by hand to another account (`cca swap`, `--undo`, the app)       | The priority ends (`manual-swap`). The confirmation of the swap says "This ends the priority of <label> (hh:mm left)". A swap to the priority account itself does not end it, and neither does a swap an agent asks for through MCP.   |
| `cca priority stop`                                                       | The priority ends (`cancelled`). The slot stays where it is and the normal rule decides from there.                                                                                                                                    |
| `cca priority extend --by hh:mm`                                          | The deadline moves later, never past 72 hours from now.                                                                                                                                                                                |

A priority that ends by itself (`expired`, `week-exhausted`, `login-invalid`, `account-removed`) sends one notice. One you ended (`cancelled`, `replaced`, `manual-swap`) does not.

While a priority runs, `cca priority status` also says when another account has a week about to expire with leftover (`expiringElsewhere`). It only informs: a priority never leaves for it. Only in a relay does the normal rule tend to use that account first.

### How it reads

`cca auto status` shows the mode `priority` while one is running, and the same object as `cca priority status` in `priority`: account, deadline and time left, phase, why it waits, where the slot is during a relay and when it comes back, the stop percent and the last one that ended with its reason. The decisions in `cca auto decisions` use `priority-hold`, `priority-enter`, `priority-return`, `priority-ended` and `priority-blocked-by-folder`. The events `priority.started`, `priority.phase` and `priority.ended` are written to `events.jsonl`, and a swap made for a priority carries the same code as `reasonCode` in `swap-log`. `cca auto simulate --scenario priority-hold` (and `priority-relay`, `priority-return`, `priority-week-exhausted`, `priority-expired`) plays each case with fictional accounts.

## 15. Which rule wins

When two rules want different things, the one higher in this list decides.

1. **Hard limits.** The guard pause, the authorization (`auto.json`), the folder policy, the reservations and the exclusion of an account always hold, above everything.
2. **Priority.** While it holds the account, there is no burn and no harvest to leave it: the account was chosen on purpose. In a relay the normal rule picks first the accounts whose week is about to expire.
3. **The week that is about to expire** (switch on). It goes over the threshold, the near-reset rule, the ceiling, the projection, the minimum interval and the preferred class, in every mode. In notify-only its swaps are told, not made.
4. **Respect my manual swap.** It also holds the harvest move for the time that is set. It does not hold a block or an urgent exit.
5. **Balance, or the rest of the default.** In balance mode, the move by difference of pressure. In the others, the threshold, the pace, the near-reset rule and the destination order.

Notify-only is not a rule of this list: it changes whether the decision is carried out, not what it is.

## 16. Files

The modes and the priority are kept in files of their own, next to the strict `auto.json`.

| File                     | Content                                                                                                                                                                                                                                                               |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auto-modes.json`        | `version` (1), `mode`, `notifyOnly`, `respectManualMinutes`, `weekExpiryEnabled`, `balance` (`spreadPoints`, `floorPercent`, `weekWeight`), `excludedAccounts` and `migrations` (markers such as `week-window-15` and `auto-default-on`). Missing file: the defaults. |
| `priority.json`          | The priority in force: account, start, deadline, stop percent, phase and since when, what it waits for, where the slot is in a relay, when it returns, who started it. Removed when the priority ends.                                                                |
| `priority-last-end.json` | How the last priority ended: account, instant and reason.                                                                                                                                                                                                             |

All three are written atomically with mode `0600`, under a lock. A missing file means the defaults (or no priority). `cca` never throws on them in the monitor: a broken, unreadable or newer file reads as the defaults (or no priority), and `settings set` and `account set-auto-swap` refuse to overwrite an `auto-modes.json` they cannot read, because it may belong to a newer `cca`.

Why not fields in `auto.json`: that file is validated strictly, so a `cca` that does not know a field rejects the whole file as invalid, and unattended swapping stops. With the new settings in their own files, an older `cca` keeps reading `auto.json` untouched. What an older `cca` does when it finds the new files: it does not know them and never opens them. It decides with the default rule, so it ignores the mode, notify-only, the respect for a manual swap, the exclusions and a priority, and it will swap in cases the new version would hold. A priority left on disk is not touched by the older version; with the new version back, it is still in force if its deadline has not passed, and otherwise it ends as `expired` on the next run. Going back to an older version is possible; turning the new settings off first is safer.

## 17. Settings and environment

| Name                     | Where             | Values                   | Default   | If it is missing or wrong                                                                                                                                      |
| ------------------------ | ----------------- | ------------------------ | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `weekExpiryEnabled`      | `auto-modes.json` | `true`, `false`          | `true`    | Missing file or field: on.                                                                                                                                     |
| `harvestWeekHours`       | `auto.json`       | multiple of 5, 5 or more | 15        | Missing: 15. Not allowed in the file: read as 15 with a notice (0 reads as the switch off). 12 is migrated to 15 once.                                         |
| `nearResetWeekHours`     | `auto.json`       | multiple of 5, 5 or more | 15        | Missing: 15. Not allowed in the file: read as 15 with a notice. 12 is migrated to 15 once.                                                                     |
| `autoMode`               | `auto-modes.json` | `default`, `balance`     | `default` | Missing: `default`. A value that is not allowed makes the file unusable and the defaults apply (`config-invalid` on a write).                                  |
| `notifyOnly`             | `auto-modes.json` | `true`, `false`          | `false`   | Missing: off.                                                                                                                                                  |
| `respectManualMinutes`   | `auto-modes.json` | whole number, 0 or more  | 0         | Missing: 0, which is off.                                                                                                                                      |
| `balance.spreadPoints`   | `auto-modes.json` | number above 0           | 25        | Missing: 25.                                                                                                                                                   |
| `balance.floorPercent`   | `auto-modes.json` | number, 0 to 100         | 15        | Missing: 15.                                                                                                                                                   |
| `balance.weekWeight`     | `auto-modes.json` | number above 0           | 1.5       | Missing: 1.5.                                                                                                                                                  |
| excluded accounts        | `auto-modes.json` | list of account ids      | empty     | Missing: no account is excluded. An id that is no longer registered does nothing.                                                                              |
| `minRunwayMinutes`       | `auto.json`       | whole number, 0 or more  | 15        | Missing: 15. Listed by `settings` since this version.                                                                                                          |
| `CCA_AUTO_MODE`          | environment       | `balance`                | unset     | Unset, empty or another value: the file decides. `balance` forces balance for that process. Set it before `cca auto install-schedule` for the jobs to keep it. |
| `CCA_AUTO_BURN_EXPIRING` | environment       | `0`, `1`                 | unset     | Unchanged (section 3).                                                                                                                                         |

The duration of a priority (00:15 to 72:00) and the default `--stop-at` (100) are not settings: they are fixed in the code.

## 18. Automatic swap is on by default

With no `auto.json`, unattended swapping is on: `cca` acts as if the file said `enabled` and `unattended`, with `authorizedBy` `default` and every parameter at its default. Nothing is written for it. The scheduled job (`cca auto install-schedule`) and the Claude Code limit hook are what run the monitor; this default means that once one of them exists nothing else has to be enabled.

- An `auto.json` that exists always wins. A file with `enabled` false stays off, including one that only came from an earlier `settings set` and never held an authorization (`authorizedBy` null). A file that is on stays as it is.
- `cca auto disable` with no file writes one with `enabled` and `unattended` false and `authorizedBy` null, and every other field at its default, so "off" persists. `cca auto enable` afterwards turns it on and records `the user, via cca auto enable`.
- A file first created from the default by `settings set`, `cca auto config --burn-expiring` or the `cca_setting` tool holds `enabled` and `unattended` true and `authorizedBy` `default`: it changes nothing about what runs.
- A guard pause beats the default, as it beats everything.
- `cca auto status` and `cca auto config` show `Authorized by: default (automatic swap is on by default; turn it off with cca auto disable)` and a warning while there is no file. The first monitor run that acts on the default sends one notification with the same text and the way to turn it off (marker `auto-default-on` in `auto-modes.json`, event `config.default-on`); a failed notification never stops the run.
- `cca auto install-schedule` stays an explicit step. It warns only when the file says swapping is off.

## Parameters

All parameters live in `auto.json` with defaults; `cca auto enable` changes them, and an omitted option keeps the current value. The modes, the week switch, the exclusions and the priority are not in this table: they live in files of their own (section 16) and their settings are in section 17.

| Option of `cca auto enable`              | Field                         | Default | Purpose                                                                                                                                                          |
| ---------------------------------------- | ----------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--threshold`                            | `thresholdPercent`            | 85      | Leave here when the reset is far                                                                                                                                 |
| (`auto.json` only)                       | `moveToFirstReturn`           | true    | With every account spent, move the slot to the one that returns first (and warn once)                                                                            |
| `--min-destination-gain`                 | `minDestinationGainPercent`   | 5       | A destination above the threshold must be this many points lighter than the active account                                                                       |
| `--emergency-slack`                      | `emergencySlackPercent`       | 1       | Headroom a destination needs when the active account is blocked, at 99% or about to overflow                                                                     |
| `--near-reset-5h-min`                    | `nearResetFiveHourMinutes`    | 45      | A 5 hour reset within this many minutes counts as near                                                                                                           |
| `--near-reset-week-h`                    | `nearResetWeekHours`          | 15      | A weekly reset within this many hours counts as near (multiple of 5, from 5; section 12)                                                                         |
| `--near-reset-ceiling`                   | `nearResetCeilingPercent`     | 98      | How far to go with a near reset                                                                                                                                  |
| `--min-candidate-slack`                  | `minCandidateSlackPercent`    | 5       | Minimum headroom of a destination                                                                                                                                |
| `--projection-horizon-min`               | `projectionHorizonMinutes`    | 10      | Horizon of the projection                                                                                                                                        |
| `--projection-lookback-min`              | `projectionLookbackMinutes`   | 30      | History used for the pace                                                                                                                                        |
| `--harvest-week-h`                       | `harvestWeekHours`            | 15      | Another account's weekly reset counts as soon (multiple of 5, from 5; section 12)                                                                                |
| `--harvest-min-slack`                    | `harvestMinSlackPercent`      | 5       | Minimum leftover worth two swaps                                                                                                                                 |
| `--burn-expiring` / `--no-burn-expiring` | `burnExpiring`                | on      | Use up an account whose week resets within `harvestWeekHours` (also `CCA_AUTO_BURN_EXPIRING=0\|1`, `cca auto config`, MCP `cca_setting`)                         |
| `--ceiling`                              | `ceilingPercent`              | 97      | Any window at or above this leaves at once, skipping the minimum interval                                                                                        |
| `--safety-margin`                        | `safetyMarginPercent`         | 3       | The projection leaves at 100 minus this margin inside the horizon                                                                                                |
| `--projection-short-min`                 | `projectionShortMinutes`      | 5       | Window of the short-term rate                                                                                                                                    |
| `--projection-min-span-min`              | `projectionMinSpanMinutes`    | 2       | Shortest span (min) a usage rate is measured over; points closer than this make no rate                                                                          |
| `--projection-safety-factor`             | `projectionSafetyFactor`      | 1.25    | Multiplier on the measured rate (minimum 1)                                                                                                                      |
| `--check-min-seconds`                    | `checkMinSeconds`             | 10      | Shortest wait between checks (near an exit or rising fast); never below the measurement time                                                                     |
| `--measure-latency-seconds`              | `measureLatencySeconds`       | 30      | How long one measurement takes, at most: the floor of the interval and the lead of the projection                                                                |
| `--inactive-measure-seconds`             | `inactiveMeasureSeconds`      | 240     | Accounts other than the active one are measured for real when their numbers are older than this                                                                  |
| `--check-max-seconds`                    | `checkMaxSeconds`             | 300     | Longest wait between checks (idle)                                                                                                                               |
| `--min-measure-seconds`                  | `minMeasureSeconds`           | 5       | Minimum time between two real measurements                                                                                                                       |
| `--swap-persist-min`                     | `swapPersistMinutes`          | 5       | An urgent swap retries for this long (minutes); 0 turns persistence off                                                                                          |
| `--swap-retry-initial-ms`                | `swapRetryInitialMs`          | 2000    | First wait between attempts of a persistent swap                                                                                                                 |
| `--swap-retry-max-ms`                    | `swapRetryMaxMs`              | 5000    | Longest wait between attempts (the wait grows by half each time)                                                                                                 |
| `--urgent-recent-write-ms`               | `urgentRecentWriteMs`         | 2000    | Recent-write window of an urgent swap (the strict window is 10 s)                                                                                                |
| `--run-lock-wait-seconds`                | `runLockWaitSeconds`          | 30      | How long a run that lost the run lock waits for the holder                                                                                                       |
| `--swap-slow-notify-seconds`             | `swapSlowNotifySeconds`       | 30      | An urgent swap this slow is mentioned in the notification                                                                                                        |
| (environment only)                       | `CCA_AUTO_MODE`               | unset   | `balance` selects the balance decision of section 11 for the process and wins over `autoMode`; anything else leaves the file to decide                           |
| `--unknown-load-pp-min`                  | `unknownLoadPercentPerMinute` | 1       | Pace (points per minute of the candidate's 5 hour window) assumed when no load is known and sessions are open; 0 = no floor. `cca auto config` shows it          |
|                                          | `minRunwayMinutes`            | 15      | A destination that would last fewer minutes under the current load is passed over; edit the file to change it                                                    |
|                                          | `capacityWeights`             | `{}`    | Optional relative window size per account id (tokens per point of the 5 hour window); overrides the plan label and the learned ratio; edit the file to change it |
|                                          | `minMinutesBetweenSwaps`      | 30      | Minimum interval between swaps; edit the file to change it                                                                                                       |
|                                          | `preferClass`                 | `work`  | Preferred class; edit the file to change it                                                                                                                      |
|                                          | `returnMarginPercent`         | 20      | Margin below the threshold for returning to the preferred class; edit the file to change it                                                                      |

The history that feeds the projection is `usage-history.json`: the last 6 hours, at most 100 points per account, ids, times and percentages only, plus the optional burn profile per account (peak, p90, count, time). It is recorded on every run with `--apply`, for measured accounts only. `auto-state.json` also holds `nextCheckAt` and `lastMeasuredAt`. The launchd tick is not a field of `auto.json`: it is the `--every` of `cca auto install-schedule`. Keep `projectionHorizonMinutes` at least twice `checkMaxSeconds` (in minutes) so that two idle checks fit inside the horizon.

## Trade-offs

- Weekends of resets produce more swaps (a harvest and its return) and fewer pointless swaps near a reset.
- Percentages of different plans (for example Pro and Team) are not the same number of tokens. The order compares deadline and headroom, and the runway under the current load keeps it from choosing a small window that would run out in minutes; the window sizes themselves are estimates (override, learned, plan label), so set `capacityWeights` if you know them.
- An exit at the threshold is no longer held by the minimum interval. With every account at or above the threshold, a swap goes to a lighter one only, so repeated swaps are possible while they are all close to full; that is the accepted cost of not being stranded.
- Without stored history the projection does nothing; the ceiling and the blocked rule still apply.
- Several agents that start between two measurements are only seen at the next one; the safety factor and the short check interval near an exit are what cover that gap.
- Files written by a newer version have fields that an older version (which validates strictly) rejects. Going back to an older version requires rewriting `auto.json` with `cca auto enable` from that version. An older version also has no default: with no `auto.json` it swaps nothing (section 18). The modes, the week switch, the exclusions and the priority are in files of their own for this reason (section 16).
- The default week windows grew from 12 h to 15 h. In the synthetic comparison (`tools/sim/CALIBRATION.md`), 15 h did not beat 12 h or 10 h on blocks per day or on leftover; 15 h was chosen because a window of 15 h fits three whole 5 hour windows, which is what it takes to spend the leftover of a week before it renews. Anyone who prefers the more cautious value sets 10 h.
- A priority overrides the normal rule on purpose. During one, the account in the slot can be taken to a full 5 hour window while another account has room; that is the point of it, and the relay and the return keep the cost to the time the window is full.

## Alternatives that were rejected

- **Value at risk = headroom divided by time to reset.** It inverts the intended example: an account with 62% that expires in about 5.5 days (0.46 %/h) would rank behind one with 100% that expires in 7 days (0.6 %/h), although the first headroom expires sooner. For perishable capacity the order by deadline (earliest deadline first) wastes nothing when everything can be used; the ratio measures pressure, not order.
- **Harvest the 5 hour window too.** Every account has a 5 hour window that resets every 5 hours; harvesting it would mean swapping constantly. The budget that is really lost is the weekly one.
- **Always rebalance by expiry** (swap even below the threshold whenever another account expires earlier). It swaps too much for a small gain; the harvest covers the case that matters, leftovers that expire within hours.
- **Projection by average rate.** It smooths the bursts that make accounts overflow; the largest of the short, long and peak rates is pessimistic on purpose.
- **A fixed short interval.** Measuring every 30 seconds all day would run the usage command thousands of times for an idle account; the interval adapts instead.

### Times in messages

Every instant in a notification, log line or `cca auto simulate` output is written as `2026-12-08 14:30 UTC`: date, time and the time zone label. The zone is UTC unless the command is given another one, so a message never leaves the reader guessing which clock it uses.

## Stale vault copies

A parked account whose vault copy is marked stale (`vault-obsolete`: the account was last live in the slot, or the slot changed outside cca) used to be dropped as a destination even when its own folder held a valid login. The run now heals it before deciding, only when it matters: the active account is within 15 points of `thresholdPercent` (or cannot be measured), the stale account has a folder (`configDir`) whose live identity matches the registered one (no identity issue), and both windows were measured with at least the minimum headroom. Healing is `cca vault import <id> --from <folder> --allow-shared-owner` done by the job; it writes a `vault-copy-healed` event and a log line, and the same run goes on to decide with the fresh copy.

Healing leaves two holders of one refresh token (the folder and the vault copy), which can race when both refresh. An independent token needs a login by the owner (`cca vault login <id> --replace`). When the heal fails, or the account has no folder, and the active account is past the threshold, the over-threshold alarm says which free account was left out, its measured headroom, the reason and the exact command, once per situation.
