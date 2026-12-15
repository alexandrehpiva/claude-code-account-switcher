# cca account-swap simulator

A development tool for tuning and testing the swap decision of `cca`. It plays fictitious accounts against generated
loads, calls the real decision functions (`decideUnattended` and the balance decision next to it; nothing is
re-implemented), and measures what each algorithm and parameter set costs.

Everything is offline and deterministic: the same seed gives the same numbers. It reads and writes no file of the user,
never touches the Keychain, `~/.claude*` or the network, and uses no real account or e-mail address.

> Calibration here is on synthetic loads. The numbers rank algorithms against each other under stated assumptions;
> they are not measurements of real accounts. Re-check them against real usage before trusting an absolute value.

## Quick start

```sh
pnpm sim run --algorithm standard --scenario office-normal --seed 1 --days 14
pnpm sim sweep --grid compare --matrix quick --seeds 3 --days 14 --workers 8 --out sim-output
pnpm sim list --grid balance
pnpm sim report --from sim-output/results.jsonl --out sim-output
```

`sweep` writes `results.jsonl` (one JSON object per run), `summary.csv` (one row per algorithm) and `report.md`
(ranking, best per scenario, failed jobs). `sim-output/` is ignored by git. Run big sweeps under `nice`.

| Option      | Meaning                                                                                                                                                                                           | Default       |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `--grid`    | `standard` (each knob alone), `modes` (the threshold modes and neighbours), `balance` (the balance grid), `windows` (week-window sizes), `final` (the final comparison), `compare` (a short list) | `compare`     |
| `--matrix`  | `quick` (4 scenarios) or `full` (8 scenarios)                                                                                                                                                     | `quick`       |
| `--seeds`   | seeds `1..N` per scenario                                                                                                                                                                         | 3             |
| `--days`    | simulated days per run                                                                                                                                                                            | 14            |
| `--workers` | worker processes                                                                                                                                                                                  | cores minus 2 |

The standard algorithm takes the defaults of `auto.json`, so its week windows are 15 hours with the use of the expiring week on. The grids still include a 12 hour window, which `cca settings set` no longer accepts: the simulator writes it straight into the configuration so that the old default can be compared with the new one.

## The model

One step per minute. Accounts have a plan size (units of work per point of the 5 h window), a 5 h window that opens at
the first use and renews 5 h later, and a week that renews at a staggered moment per account. All the demand goes to
the account in the slot; when that account has no room in either window, the work stalls (the metric that matters).

The job follows the real schedule: after each decision the next check is due as `checkIntervalAfter` says (10 to 300 s,
at the one-minute tick); a swap checks again at once; a block raises the limit-hit flag as the Claude Code hook does.

- **Load profiles** (`model.ts`): `office` (weekdays 9 to 18 with a lunch dip), `bursts` (random bursts of 3 to 10
  agents), `evening` (light mornings, heavy evenings, idle nights), `steady` (around the clock). The series is scaled
  so the expected weekly demand is `utilization` times the fleet's weekly capacity; `weekFactors` alternates heavy and
  light weeks.
- **Faults**: reading delay (the sample shows the state some minutes ago), failed readings of the active account (which
  feed the unmeasured-account rule), logins that expire for a while (the vault copy is stale, so the account is not a
  destination).
- **Swap cost**: each swap adds `swapOverheadUnits` of consumption on the account that receives the slot (the context
  is read again).
- **Fleets**: four equal Max 5x accounts by default; `bursts-mixed-fleet` mixes Pro, Max 5x and Max 20x sizes.

Known simplifications: one slot account carries all the load; a swap always commits; the week costs a fixed share of
5 h usage (0.15 per point, the value the tool assumes; the real ratio varies); open sessions and folder policies are
not modelled (the policy is the permissive default).

## Metrics (per run, then averaged per algorithm)

| Metric                                                     | Meaning                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `stalledMinutes`                                           | minutes with demand in which the work stopped (the slot account had no room)                           |
| `blockEvents`                                              | times an account reached 100% in the 5 h window or the week                                            |
| `fiveHourFullMinutes`, `weekFullMinutes`, `anyFullMinutes` | minutes in which some account sat at 100% in that window                                               |
| `unservedShare`                                            | share of the demand that could not be served                                                           |
| `weekLeftoverPercent`, `weekWastedUnits`                   | capacity that expired unused at the end of full weeks                                                  |
| `utilization`                                              | share of the fleet's weekly capacity used (work plus swap overhead)                                    |
| `weekSpread`, `worstSpread`                                | mean over time of the standard deviation of the weekly (and of the tighter) percentage across accounts |
| `consumptionSpread`                                        | standard deviation of each account's consumed share of its own capacity                                |
| `swapsPerDay`                                              | the cost of swapping                                                                                   |
| `meanSlotHeadroom`, `p05SlotHeadroom`, `minSlotHeadroom`   | room left (100 minus the tighter window) on the account doing the work, mean, 5th percentile and worst |
| `meanMinHeadroom`                                          | mean over time of the least room among all accounts                                                    |

The report ranks algorithms by `cost = 1 x stalled minutes/day + 30 x blocks/day + 1 x swaps/day + 0.25 x week spread`
(weights in `report.ts`; the raw columns are always kept so another weighting can be applied).

## Parallel sweeps

`pool.ts` forks worker processes (`worker.ts`), not threads, so a crash or a hang in one run cannot take the others down.
A job whose worker dies or times out is retried once on a fresh worker; if it fails again it is listed under "Failed
jobs" and the sweep goes on. Results do not depend on the worker count or the order.

## Files

| File                              | Role                                                             |
| --------------------------------- | ---------------------------------------------------------------- |
| `model.ts`                        | seeded random numbers, accounts, profiles, faults, scenario type |
| `engine.ts`                       | the minute loop and the metrics                                  |
| `algorithms.ts`                   | variants as configurations of the real decision                  |
| `scenarios.ts`                    | scenario matrices and the parameter grids                        |
| `pool.ts`, `worker.ts`, `jobs.ts` | the parallel runner                                              |
| `report.ts`                       | aggregation, CSV, Markdown                                       |
| `cli.ts`                          | `pnpm sim`                                                       |

Tests are in `tests/sim-*.test.ts`. To add an algorithm, add an `AlgorithmSpec` to a grid in `scenarios.ts`; to add a
load, add a `Profile` in `model.ts` and a template in `scenarios.ts`.
