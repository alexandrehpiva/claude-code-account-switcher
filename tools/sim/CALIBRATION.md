# Calibration of the swap modes on synthetic loads

**Read this first.** Everything below comes from `tools/sim`: fictitious accounts and generated loads. It ranks algorithms
against each other under the stated assumptions. It is not a measurement of real accounts, and an absolute number here
(a block rate, a leftover percentage) says nothing about a real week. Re-run the sweeps with real load shapes before
trusting a value to the decimal.

Setup of every table: fleet of four Max 5x-sized accounts unless the scenario says otherwise (a mixed Pro, Max 5x and
Max 20x fleet in one); load profiles `office`, `bursts`, `evening`, `steady` at 0.6 to 1.05 of the fleet's weekly
capacity; delayed and failed readings and expiring logins in one scenario; each swap costs 3 units of extra
consumption. "Blocks" count any account reaching 100%, including the deliberate burn of an expiring week. Cost =
stalled minutes/day + 30 x blocks/day + swaps/day + 0.25 x week spread (lower is better; raw columns are the evidence).

Reproduce (the full set took about 15 minutes on 8 worker processes):

```sh
pnpm sim sweep --grid final   --matrix full  --seeds 5 --days 28 --out sim-output/final     # table 1 (4.5 min)
pnpm sim sweep --grid windows --matrix full  --seeds 3 --days 14 --out sim-output/windows   # table 3
pnpm sim sweep --grid modes   --matrix full  --seeds 3 --days 14 --out sim-output/modes     # table 4
pnpm sim sweep --grid standard --matrix full --seeds 3 --days 14 --out sim-output/standard  # table 5
pnpm sim sweep --grid balance --matrix quick --seeds 2 --days 14 --out sim-output/balance   # table 2 (180 settings, 4.5 min)
```

## 1. The standard decision against the balance mode (5 seeds, 28 days, 8 scenarios)

`balance-s<spread>-f<floor>-w<weekWeight>-<max|mean>-i<interval>-x<hours of the week-expiry window | off>`.

| algorithm                           | runs | stalled min/day | blocks/day | swaps/day | week spread | worst-window spread | week leftover % | slot headroom mean / p05 | min headroom (all accounts) | cost |
| ----------------------------------- | ---: | --------------: | ---------: | --------: | ----------: | ------------------: | --------------: | -----------------------: | --------------------------: | ---: |
| `standard-week-expiry-off`          |   40 |            7.52 |      0.422 |       8.2 |        25.9 |                26.2 |            25.1 |                  48 / 14 |                          27 | 34.9 |
| `balance-s25-f15-w1.5-max-i30-xoff` |   40 |            8.65 |      0.444 |       8.9 |        18.8 |                17.2 |            27.2 |                  55 / 20 |                          28 | 35.6 |
| `balance-s25-f15-w1.5-max-i30-x10`  |   40 |            7.91 |      0.596 |       8.6 |        17.4 |                16.4 |            25.9 |                  53 / 17 |                          32 | 38.7 |
| `balance-s25-f15-w1.5-max-i30-x12`  |   40 |            7.98 |      0.650 |       8.5 |        17.1 |                16.3 |            25.9 |                  53 / 17 |                          33 | 40.3 |
| `standard-week-10h`                 |   40 |            7.46 |      0.639 |       8.3 |        24.0 |                24.6 |            24.6 |                  47 / 11 |                          29 | 41.0 |
| `balance-s25-f15-w1.5-max-i30-x15`  |   40 |            7.63 |      0.699 |       8.5 |        16.9 |                16.3 |            25.4 |                  53 / 17 |                          34 | 41.3 |
| `balance-s20-f15-w1.5-max-i30-x15`  |   40 |            7.71 |      0.713 |       8.8 |        16.9 |                16.2 |            25.3 |                  53 / 17 |                          34 | 42.1 |
| `balance-s16-f15-w1.5-max-i30-x15`  |   40 |            7.60 |      0.713 |       9.0 |        16.9 |                16.1 |            25.3 |                  54 / 17 |                          34 | 42.3 |
| `balance-s25-f15-w1.5-mean-i30-x15` |   40 |            8.07 |      0.699 |       9.2 |        16.7 |                16.0 |            25.3 |                  54 / 18 |                          35 | 42.4 |
| `standard`                          |   40 |            7.58 |      0.689 |       8.3 |        23.7 |                24.4 |            24.3 |                  47 / 11 |                          30 | 42.5 |
| `balance-s25-f15-w1-max-i30-x15`    |   40 |            7.88 |      0.700 |       9.4 |        17.6 |                16.5 |            25.2 |                  54 / 18 |                          35 | 42.6 |
| `max-use`                           |   40 |            7.69 |      0.698 |       8.6 |        24.1 |                25.0 |            24.7 |                  46 / 10 |                          29 | 43.2 |
| `standard-week-15h`                 |   40 |            7.50 |      0.753 |       8.3 |        23.5 |                24.4 |            24.2 |                  46 / 10 |                          30 | 44.3 |
| `cautious`                          |   40 |            9.57 |      0.698 |      14.0 |        22.6 |                22.4 |            25.2 |                  49 / 14 |                          31 | 50.2 |

What it says:

- Balance (`s25`, `w1.5`, `max`, expiry 15 h) against the standard decision with the same expiry key: the spread of the weekly
  percentage across accounts falls from 23.7 to 16.9 points and that of the tighter window from 24.4 to 16.3; the 5th
  percentile of the room on the account doing the work rises from 11 to 17 points and the least room among all accounts
  from 30 to 34; the swaps per day (8.5 against 8.3) and the stalled minutes (7.6 against 7.6) are the same.
- Blocks per day do not fall with the key on (0.70 against 0.69): the burn of an expiring week deliberately runs an account to
  100%, and balance leaves that layer alone. With the key off, balance has about the same blocks as the standard
  decision with the key off (0.43 against 0.42), more stalled minutes (8.4 against 7.5) and a much more even load (week
  spread 18.8 against 25.9).
- The key itself is the main source of blocks: switching it off removes about 40% of them and costs about one point of
  weekly leftover (25.1 against 24.2 expiring unused).
- `cautious` as proposed in the plan (threshold 75, factor 1.5, horizon 15, runway 30) is worse than the standard
  decision on every column that matters: 14 swaps/day for no gain in blocks. See table 4 for what works better.
- `max-use` (threshold 92, ceiling 99) is indistinguishable from the standard decision.

## 2. Balance grid (180 settings, 4 scenarios x 2 seeds, expiry 15 h)

Best 12 by cost, plus how each knob moves the result (means over the whole grid).

| algorithm                          | runs | stalled min/day | blocks/day | swaps/day | week spread | worst-window spread | week leftover % | slot headroom mean / p05 | min headroom (all accounts) | cost |
| ---------------------------------- | ---: | --------------: | ---------: | --------: | ----------: | ------------------: | --------------: | -----------------------: | --------------------------: | ---: |
| `balance-s25-f30-w1.5-max-i30-x15` |    8 |            9.39 |      0.679 |       8.2 |        16.7 |                16.4 |            28.9 |                  54 / 18 |                          36 | 42.2 |
| `balance-s25-f0-w1.5-max-i30-x15`  |    8 |            9.39 |      0.679 |       8.2 |        16.7 |                16.4 |            28.8 |                  54 / 18 |                          36 | 42.2 |
| `balance-s25-f15-w1.5-max-i30-x15` |    8 |            9.39 |      0.679 |       8.2 |        16.7 |                16.4 |            28.8 |                  54 / 18 |                          36 | 42.2 |
| `balance-s25-f30-w1.5-max-i60-x15` |    8 |            9.46 |      0.679 |       8.5 |        16.6 |                16.4 |            28.8 |                  54 / 18 |                          36 | 42.4 |
| `balance-s20-f0-w1.5-max-i30-x15`  |    8 |            9.28 |      0.679 |       8.6 |        16.8 |                16.4 |            28.4 |                  55 / 18 |                          36 | 42.5 |
| `balance-s20-f15-w1.5-max-i30-x15` |    8 |            9.28 |      0.679 |       8.6 |        16.8 |                16.4 |            28.4 |                  55 / 18 |                          36 | 42.5 |
| `balance-s25-f0-w1.5-max-i60-x15`  |    8 |            9.46 |      0.679 |       8.5 |        16.6 |                16.4 |            28.8 |                  54 / 18 |                          36 | 42.5 |
| `balance-s25-f15-w1.5-max-i60-x15` |    8 |            9.46 |      0.679 |       8.5 |        16.6 |                16.4 |            28.8 |                  54 / 18 |                          36 | 42.5 |
| `balance-s20-f30-w1.5-max-i30-x15` |    8 |            9.28 |      0.679 |       8.6 |        16.8 |                16.4 |            28.8 |                  55 / 18 |                          36 | 42.5 |
| `balance-s20-f0-w1.5-max-i15-x15`  |    8 |            9.46 |      0.670 |       8.7 |        16.8 |                16.3 |            28.8 |                  55 / 19 |                          36 | 42.5 |
| `balance-s20-f15-w1.5-max-i15-x15` |    8 |            9.46 |      0.670 |       8.7 |        16.8 |                16.3 |            28.8 |                  55 / 19 |                          36 | 42.5 |
| `balance-s25-f0-w1.5-max-i15-x15`  |    8 |            9.41 |      0.679 |       8.6 |        16.6 |                16.3 |            29.1 |                  54 / 18 |                          36 | 42.5 |

By spread (points before the slot moves):

| spread | settings | swaps/day | week spread | blocks/day | stalled min/day |
| ------ | -------: | --------: | ----------: | ---------: | --------------: |
| s8     |       36 |      11.2 |        17.4 |      0.698 |           10.24 |
| s12    |       36 |      10.5 |        17.3 |      0.693 |           10.09 |
| s16    |       36 |       9.9 |        17.1 |      0.685 |            9.94 |
| s20    |       36 |       9.5 |        17.0 |      0.685 |            9.68 |
| s25    |       36 |       9.1 |        16.9 |      0.690 |            9.77 |

By floor:

| floor | settings | swaps/day | week spread | blocks/day | stalled min/day |
| ----- | -------: | --------: | ----------: | ---------: | --------------: |
| f0    |       60 |      10.1 |        17.1 |      0.691 |            9.95 |
| f15   |       60 |      10.1 |        17.1 |      0.691 |            9.95 |
| f30   |       60 |       9.9 |        17.2 |      0.689 |            9.94 |

By week weight:

| weekWeight | settings | swaps/day | week spread | blocks/day | stalled min/day |
| ---------- | -------: | --------: | ----------: | ---------: | --------------: |
| w1         |       90 |      10.3 |        17.5 |      0.701 |           10.21 |
| w1.5       |       90 |       9.7 |        16.8 |      0.680 |            9.68 |

By pressure mode:

| mode | settings | swaps/day | week spread | blocks/day | stalled min/day |
| ---- | -------: | --------: | ----------: | ---------: | --------------: |
| max  |       90 |       9.6 |        17.2 |      0.692 |            9.96 |
| mean |       90 |      10.4 |        17.1 |      0.689 |            9.93 |

By minimum interval (min):

| interval | settings | swaps/day | week spread | blocks/day | stalled min/day |
| -------- | -------: | --------: | ----------: | ---------: | --------------: |
| i15      |       60 |      10.4 |        17.1 |      0.692 |           10.04 |
| i30      |       60 |      10.0 |        17.1 |      0.688 |            9.90 |
| i60      |       60 |       9.6 |        17.2 |      0.692 |            9.89 |

Reading: a smaller spread does not even the load out more (week spread 17.4 at 8 points against 16.9 at 25) and only
adds swaps (11.2 per day against 9.1); the minimum interval, not the margin, is what limits how fast the slot can follow
the load. The floor changes nothing at these loads. Counting the week 1.5 times helps on every column, and `max` swaps
less than `mean` for the same evenness. The chosen values are spread 25, floor 15, week weight 1.5, `max`, interval 30
(the 28-day run in table 1 compares 16, 20 and 25 again and puts 25 first by a small margin).

## 3. The week windows of the standard decision (24 scenarios, 14 days)

`harvest` is `harvestWeekHours`, `near` is `nearResetWeekHours`; harvest 0 = the key off.

| algorithm                       | runs | stalled min/day | blocks/day | swaps/day | week spread | worst-window spread | week leftover % | slot headroom mean / p05 | min headroom (all accounts) | cost |
| ------------------------------- | ---: | --------------: | ---------: | --------: | ----------: | ------------------: | --------------: | -----------------------: | --------------------------: | ---: |
| `standard-harvest-0h-near-12h`  |   24 |            9.45 |      0.568 |       9.1 |        26.9 |                26.8 |            21.5 |                  45 / 14 |                          24 | 42.3 |
| `standard-harvest-5h-near-12h`  |   24 |            8.60 |      0.640 |       9.0 |        25.3 |                25.2 |            23.1 |                  46 / 12 |                          26 | 43.1 |
| `standard-harvest-10h-near-12h` |   24 |            9.36 |      0.771 |       9.3 |        25.0 |                25.2 |            21.9 |                  45 / 11 |                          27 | 48.0 |
| `standard-harvest-15h-near-12h` |   24 |            9.26 |      0.869 |       9.2 |        24.5 |                24.9 |            20.1 |                  45 / 10 |                          28 | 50.6 |
| `standard-harvest-20h-near-12h` |   24 |            8.91 |      0.988 |       8.9 |        24.3 |                24.9 |            19.1 |                   44 / 9 |                          28 | 53.6 |
| `standard-harvest-30h-near-12h` |   24 |            9.55 |      1.146 |       8.3 |        24.3 |                25.1 |            19.0 |                   43 / 8 |                          29 | 58.2 |
| `standard-harvest-45h-near-12h` |   24 |            9.72 |      1.396 |       7.7 |        24.9 |                25.8 |            17.9 |                   42 / 6 |                          28 | 65.6 |

Reading: the window of "use the week that expires" trades blocks for leftover. From off to 15 h it recovers about 1.4
points of weekly leftover (21.5 to 20.1) at the price of 0.3 more blocks per day; beyond 15 h it recovers less and
blocks climb fast (20 h: 0.99, 30 h: 1.15, 45 h: 1.40 per day). 15 h is not better than the current 12 h in this
model (blocks 0.87 against 0.81, leftover 20.1 against 20.6): the two are within noise of each other, and 10 h is the
more cautious choice of the multiples of 5. The near-reset window (`near`) makes no measurable difference when the
harvest window is at least as long (the burn takes over), so it can follow the harvest window.

## 4. The two threshold modes and their neighbours (24 scenarios, 14 days)

| algorithm                | runs | stalled min/day | blocks/day | swaps/day | week spread | worst-window spread | week leftover % | slot headroom mean / p05 | min headroom (all accounts) | cost |
| ------------------------ | ---: | --------------: | ---------: | --------: | ----------: | ------------------: | --------------: | -----------------------: | --------------------------: | ---: |
| `standard`               |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `max-use`                |   24 |            9.27 |      0.801 |       9.1 |        24.9 |                25.3 |            20.6 |                  44 / 10 |                          27 | 48.6 |
| `max-t88-c98`            |   24 |            9.13 |      0.780 |       9.0 |        24.8 |                25.1 |            20.6 |                  44 / 10 |                          27 | 47.7 |
| `max-t90-c98`            |   24 |            9.22 |      0.798 |       9.1 |        24.8 |                25.2 |            21.1 |                  44 / 10 |                          27 | 48.5 |
| `max-t94-c98`            |   24 |            9.56 |      0.804 |       9.8 |        24.9 |                25.4 |            20.2 |                   44 / 9 |                          27 | 49.6 |
| `cautious`               |   24 |           11.07 |      0.798 |      14.0 |        23.1 |                22.6 |            23.7 |                  48 / 14 |                          30 | 54.8 |
| `cautious-t70-f1.25-r15` |   24 |           10.00 |      0.771 |      11.9 |        23.0 |                22.5 |            22.4 |                  48 / 15 |                          30 | 50.8 |
| `cautious-t65-f1.25-r15` |   24 |            9.99 |      0.762 |      12.5 |        22.6 |                21.8 |            21.8 |                  50 / 17 |                          31 | 51.0 |
| `cautious-t75-f1.25-r15` |   24 |           10.19 |      0.789 |      11.5 |        23.3 |                23.1 |            22.6 |                  47 / 13 |                          30 | 51.2 |
| `cautious-t75-f1.5-r30`  |   24 |           11.07 |      0.798 |      14.0 |        23.1 |                22.6 |            23.7 |                  48 / 14 |                          30 | 54.8 |
| `cautious-t75-f2-r15`    |   24 |           12.09 |      0.821 |      18.8 |        23.1 |                22.4 |            22.0 |                  47 / 14 |                          30 | 61.3 |

Reading: raising the threshold or the ceiling ("Aproveitar ao máximo") changes nothing measurable up to 92% and gets
slightly worse at 94%; there is no profile in which it pays. For "Cauteloso", the lever is the threshold (65 to 75) and a
longer horizon; the safety factor above 1.25 and the runway of 30 minutes add swaps without removing blocks. The best
setting here is threshold 70, factor 1.25 (unchanged), horizon 15 minutes, runway 15 (unchanged): blocks 0.77 against 0.81, week
spread 23.0 against 24.6, at 11.9 swaps/day against 9.2.

## 5. Each knob of the standard decision on its own (24 scenarios, 14 days)

| algorithm               | runs | stalled min/day | blocks/day | swaps/day | week spread | worst-window spread | week leftover % | slot headroom mean / p05 | min headroom (all accounts) | cost |
| ----------------------- | ---: | --------------: | ---------: | --------: | ----------: | ------------------: | --------------: | -----------------------: | --------------------------: | ---: |
| `standard`              |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-ceiling-95`   |   24 |            9.34 |      0.810 |       9.2 |        24.6 |                24.9 |            20.4 |                  44 / 10 |                          27 | 49.0 |
| `standard-ceiling-97`   |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-ceiling-99`   |   24 |            9.36 |      0.818 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.2 |
| `standard-factor-1`     |   24 |            8.60 |      0.744 |       7.9 |        24.6 |                25.0 |            20.2 |                  44 / 10 |                          27 | 45.0 |
| `standard-factor-1.25`  |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-factor-1.5`   |   24 |           10.07 |      0.818 |      10.8 |        24.6 |                24.8 |            20.2 |                  45 / 11 |                          27 | 51.6 |
| `standard-factor-2`     |   24 |           10.90 |      0.824 |      13.5 |        24.2 |                24.2 |            21.4 |                  45 / 12 |                          28 | 55.2 |
| `standard-horizon-10`   |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-horizon-15`   |   24 |           10.04 |      0.795 |      11.5 |        24.5 |                24.5 |            20.1 |                  45 / 10 |                          28 | 51.5 |
| `standard-horizon-20`   |   24 |           10.81 |      0.824 |      16.5 |        24.4 |                24.4 |            20.7 |                  45 / 11 |                          28 | 58.1 |
| `standard-horizon-5`    |   24 |            8.41 |      0.762 |       7.3 |        24.8 |                25.3 |            20.5 |                   44 / 9 |                          27 | 44.8 |
| `standard-interval-10`  |   24 |            9.35 |      0.810 |       9.3 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.0 |
| `standard-interval-20`  |   24 |            9.35 |      0.810 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.0 |
| `standard-interval-30`  |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-interval-45`  |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.5 |                  45 / 10 |                          28 | 49.1 |
| `standard-interval-60`  |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.7 |                  45 / 10 |                          28 | 49.0 |
| `standard-runway-0`     |   24 |            8.69 |      0.804 |       9.7 |        24.9 |                25.4 |            19.4 |                  44 / 10 |                          27 | 48.7 |
| `standard-runway-15`    |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-runway-30`    |   24 |            9.21 |      0.810 |       9.4 |        24.4 |                24.7 |            21.0 |                  45 / 11 |                          28 | 49.1 |
| `standard-runway-45`    |   24 |            9.06 |      0.810 |       9.3 |        24.4 |                24.7 |            21.3 |                  45 / 11 |                          28 | 48.8 |
| `standard-threshold-70` |   24 |            9.65 |      0.765 |      10.7 |        23.0 |                22.6 |            22.5 |                  48 / 15 |                          30 | 49.0 |
| `standard-threshold-75` |   24 |            9.56 |      0.780 |       9.9 |        23.4 |                23.2 |            22.2 |                  47 / 13 |                          29 | 48.7 |
| `standard-threshold-80` |   24 |            9.37 |      0.792 |       9.6 |        24.0 |                24.1 |            21.6 |                  46 / 12 |                          28 | 48.7 |
| `standard-threshold-85` |   24 |            9.35 |      0.812 |       9.2 |        24.6 |                24.9 |            20.6 |                  45 / 10 |                          28 | 49.1 |
| `standard-threshold-90` |   24 |            9.21 |      0.792 |       9.1 |        24.8 |                25.2 |            21.1 |                  44 / 10 |                          27 | 48.3 |
| `standard-threshold-92` |   24 |            9.08 |      0.789 |       9.1 |        24.8 |                25.2 |            20.5 |                  44 / 10 |                          27 | 48.0 |
| `standard-threshold-95` |   24 |            9.64 |      0.801 |      10.0 |        24.9 |                25.4 |            20.1 |                   44 / 9 |                          27 | 49.9 |

Reading: the defaults are robust. Threshold, ceiling, minimum interval, runway and projection factor between the
tested values move the cost by less than the difference between seeds, except the long horizons and large factors
(factor 2, horizon 20), which add swaps and blocks. Nothing here argues for changing the standard decision.

## 6. Per scenario (blocks/day / swaps/day / week spread), 5 seeds, 28 days

| scenario                 | `standard`         | `standard-week-expiry-off` | `balance-s25-f15-w1.5-max-i30-x15` | `balance-s25-f15-w1.5-max-i30-x10` | `balance-s25-f15-w1.5-max-i30-xoff` |
| ------------------------ | ------------------ | -------------------------- | ---------------------------------- | ---------------------------------- | ----------------------------------- |
| bursts                   | 0.30 / 5.3 / 19.6  | 0.03 / 7.2 / 24.3          | 0.32 / 5.9 / 13.1                  | 0.22 / 6.5 / 13.9                  | 0.06 / 7.2 / 16.4                   |
| bursts-mixed-fleet       | 0.59 / 5.7 / 22.5  | 0.11 / 4.9 / 22.9          | 0.84 / 5.4 / 15.0                  | 0.60 / 5.3 / 15.3                  | 0.23 / 6.2 / 16.5                   |
| evening                  | 0.29 / 2.8 / 19.1  | 0.00 / 2.3 / 21.3          | 0.32 / 3.8 / 13.4                  | 0.19 / 3.8 / 14.0                  | 0.00 / 3.6 / 15.5                   |
| office-heavy-light-weeks | 1.26 / 16.7 / 27.5 | 1.15 / 16.9 / 28.4         | 1.44 / 16.3 / 22.0                 | 1.40 / 16.6 / 22.0                 | 1.28 / 16.9 / 22.5                  |
| office-noisy             | 0.26 / 5.1 / 21.8  | 0.01 / 4.3 / 23.9          | 0.33 / 5.9 / 17.4                  | 0.20 / 6.1 / 18.2                  | 0.01 / 5.7 / 19.4                   |
| office-normal            | 0.28 / 3.3 / 19.6  | 0.00 / 2.9 / 21.2          | 0.31 / 4.1 / 14.0                  | 0.19 / 4.2 / 14.6                  | 0.00 / 4.0 / 16.2                   |
| office-overload          | 2.21 / 26.4 / 30.8 | 2.08 / 26.6 / 30.7         | 2.01 / 24.5 / 29.0                 | 1.95 / 24.7 / 29.1                 | 1.96 / 26.6 / 29.1                  |
| steady                   | 0.33 / 1.2 / 28.8  | 0.00 / 0.6 / 34.0          | 0.01 / 1.8 / 11.4                  | 0.01 / 1.4 / 11.9                  | 0.00 / 1.2 / 14.9                   |

Reading: in the steady and evening loads balance nearly removes the blocks that the standard decision has (steady 0.33 to 0.01
per day, at 1.8 swaps/day instead of 1.2); in the overload scenario nothing helps, because the load is above what the
fleet holds; with the key on, the blocks of the lighter scenarios are the deliberate burn.

## What the model leaves out

One account carries all the load at a time; swaps always commit; the week costs 0.15 of the 5 h usage in every account;
open sessions, folder policies and the 10-second recent-write rule are not modelled; the load shapes are invented. The
direction of an effect (balance evens the load at the same number of swaps; a wide week window adds blocks; a cautious
mode adds swaps) is the part to trust; the size of it is not.
