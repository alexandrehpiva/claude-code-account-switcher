import { MIN_WEEK_WINDOW_HOURS, validateWeekWindow, WEEK_WINDOW_STEP_HOURS } from "./week-expiry.js";

const MAX_PERCENT = 100;

/** Numeric smart-swap parameter (see docs/SMART-SWAP.md) that `enable` accepts. */
export interface SmartSwapParameter {
  readonly flag: string;
  readonly description: string;
  readonly key:
    | "nearResetFiveHourMinutes"
    | "nearResetWeekHours"
    | "nearResetCeilingPercent"
    | "minCandidateSlackPercent"
    | "projectionHorizonMinutes"
    | "projectionLookbackMinutes"
    | "harvestWeekHours"
    | "harvestMinSlackPercent"
    | "ceilingPercent"
    | "safetyMarginPercent"
    | "projectionShortMinutes"
    | "projectionMinSpanMinutes"
    | "projectionSafetyFactor"
    | "checkMinSeconds"
    | "checkMaxSeconds"
    | "minMeasureSeconds"
    | "measureLatencySeconds"
    | "weekPerFiveHourPoint"
    | "fiveHourRenewalMinutes"
    | "minDestinationGainPercent"
    | "emergencySlackPercent"
    | "inactiveMeasureSeconds"
    | "swapPersistMinutes"
    | "swapRetryInitialMs"
    | "swapRetryMaxMs"
    | "urgentRecentWriteMs"
    | "runLockWaitSeconds"
    | "swapSlowNotifySeconds"
    | "unknownLoadPercentPerMinute";
  readonly min: number;
  /** null = no ceiling (minutes and hours). */
  readonly max: number | null;
  /** Values come in whole steps of this size (the week windows: 5 h). Absent = any number. */
  readonly step?: number;
  /** Why a value is refused when it is written, or null; overrides the plain range message. */
  readonly validate?: (value: number) => string | null;
}

export const SMART_SWAP_PARAMETERS: readonly SmartSwapParameter[] = [
  {
    flag: "--near-reset-5h-min <minutes>",
    description:
      "a 5 h window reset within this many minutes counts as near: stay on the active account up to the ceiling",
    key: "nearResetFiveHourMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--near-reset-week-h <hours>",
    description:
      "a weekly reset within this many hours counts as near: stay on the active account up to the ceiling (multiples of 5, minimum 5)",
    key: "nearResetWeekHours",
    min: MIN_WEEK_WINDOW_HOURS,
    max: null,
    step: WEEK_WINDOW_STEP_HOURS,
    validate: validateWeekWindow,
  },
  {
    flag: "--near-reset-ceiling <percent>",
    description: "with a reset near, how far (in %) to stay on the active account",
    key: "nearResetCeilingPercent",
    min: 1,
    max: MAX_PERCENT,
  },
  {
    flag: "--min-candidate-slack <percent>",
    description: "minimum headroom (in %) for an account to be a destination",
    key: "minCandidateSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--projection-horizon-min <minutes>",
    description: "horizon (min) of the active account's usage projection",
    key: "projectionHorizonMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-lookback-min <minutes>",
    description: "how much of the history (min) goes into the usage pace",
    key: "projectionLookbackMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--harvest-week-h <hours>",
    description:
      "another account's week resetting within this many hours makes it worth harvesting its leftover first (multiples of 5, minimum 5; to not use it, turn weekExpiryEnabled off)",
    key: "harvestWeekHours",
    min: MIN_WEEK_WINDOW_HOURS,
    max: null,
    step: WEEK_WINDOW_STEP_HOURS,
    validate: validateWeekWindow,
  },
  {
    flag: "--harvest-min-slack <percent>",
    description: "minimum leftover (in %) of the week about to reset for the harvest to be worth it",
    key: "harvestMinSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--ceiling <percent>",
    description:
      "any window of the active account at or above this (in %) is an immediate exit, whatever the threshold",
    key: "ceilingPercent",
    min: 1,
    max: MAX_PERCENT,
  },
  {
    flag: "--safety-margin <percent>",
    description: "the projection leaves when it reaches 100 minus this margin (in %) inside the horizon",
    key: "safetyMarginPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--projection-short-min <minutes>",
    description: "recent window (min) whose usage slope counts as the short-term rate",
    key: "projectionShortMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-min-span-min <minutes>",
    description: "shortest span (min) a usage rate is measured over; closer points are not trusted",
    key: "projectionMinSpanMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-safety-factor <factor>",
    description:
      "multiplier on the measured usage rate, for agents that start between measurements (1 = none)",
    key: "projectionSafetyFactor",
    min: 1,
    max: null,
  },
  {
    flag: "--check-min-seconds <seconds>",
    description: "shortest wait between checks while usage is high or near an exit",
    key: "checkMinSeconds",
    min: 5,
    max: null,
  },
  {
    flag: "--check-max-seconds <seconds>",
    description: "longest wait between checks while the account is idle",
    key: "checkMaxSeconds",
    min: 5,
    max: null,
  },
  {
    flag: "--measure-latency-seconds <seconds>",
    description:
      "how long one measurement of the active account takes, at most: the floor of the check interval and the lead of the projection",
    key: "measureLatencySeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--inactive-measure-seconds <seconds>",
    description:
      "accounts other than the active one are measured for real only when their numbers are older than this (s); the rest of the time the cache answers",
    key: "inactiveMeasureSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--min-destination-gain <points>",
    description:
      "a destination above the threshold must be at least this many points lighter than the active account (stops ping-pong)",
    key: "minDestinationGainPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--emergency-slack <percent>",
    description:
      "headroom (in %) a destination needs when the active account is blocked, at 99% or about to overflow",
    key: "emergencySlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--week-per-five-hour-point <points>",
    description:
      "effective slack: week points that one 5 h point costs (learned per account from the history when it is long enough)",
    key: "weekPerFiveHourPoint",
    min: 0.001,
    max: null,
  },
  {
    flag: "--five-hour-renewal-min <minutes>",
    description: "effective slack: a 5 h window resetting within this many minutes counts as renewed",
    key: "fiveHourRenewalMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--min-measure-seconds <seconds>",
    description: "minimum time between two real measurements (a due check closer than this reuses the cache)",
    key: "minMeasureSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--unknown-load-pp-min <points>",
    description:
      "pace (points per minute of the candidate's 5 h window) assumed for a destination when no load is known and sessions are open (0 = no floor)",
    key: "unknownLoadPercentPerMinute",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-persist-min <minutes>",
    description:
      "an urgent swap keeps retrying for this long (min) before it is left to the next run (0 = few attempts only)",
    key: "swapPersistMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-retry-initial-ms <ms>",
    description: "first wait (ms) between attempts of a persistent swap; it grows by half each time",
    key: "swapRetryInitialMs",
    min: 100,
    max: null,
  },
  {
    flag: "--swap-retry-max-ms <ms>",
    description: "longest wait (ms) between attempts of a persistent swap",
    key: "swapRetryMaxMs",
    min: 100,
    max: null,
  },
  {
    flag: "--urgent-recent-write-ms <ms>",
    description: "recent-write window (ms) of an urgent swap (the strict 10 s window stays for the others)",
    key: "urgentRecentWriteMs",
    min: 0,
    max: null,
  },
  {
    flag: "--run-lock-wait-seconds <seconds>",
    description: "how long (s) a run that lost the single-flight lock waits for the run that holds it",
    key: "runLockWaitSeconds",
    min: 0,
    max: null,
  },
  {
    flag: "--swap-slow-notify-seconds <seconds>",
    description: "an urgent swap that needed at least this many seconds is mentioned in the notification",
    key: "swapSlowNotifySeconds",
    min: 0,
    max: null,
  },
];
