// Pure pacing of the measurement of the active account (see docs/SMART-SWAP.md): how long to wait, from how close
// it is to its exit, and how far ahead the next reading is. No clock, no disk.
import type { AutoConfig } from "./auto-config.js";

const SECONDS_PER_MINUTE = 60;
/** Distance to the exit (pp) at or beyond which the account is idle: the longest interval. */
export const IDLE_DISTANCE_PERCENT = 25;
/** Distance (pp) below which the interval shrinks steadily toward the minimum. */
export const CLOSE_DISTANCE_PERCENT = 10;
/** Interval (s) in the middle band, between `CLOSE_DISTANCE_PERCENT` and `IDLE_DISTANCE_PERCENT` from the exit. */
export const MIDDLE_BAND_SECONDS = 120;
/** Interval (s) at `CLOSE_DISTANCE_PERCENT` from the exit; below it the interval slides down to the minimum. */
export const CLOSE_BAND_SECONDS = 60;
/** Measurements wanted between now and the moment the account would reach its exit at the current rate. */
export const CHECKS_BEFORE_EXIT = 6;
/** Pause (s) between the end of one measurement and the start of the next, so two never overlap. */
export const MEASURE_GAP_SECONDS = 2;

export type CheckPaceParams = Pick<
  AutoConfig,
  "checkMinSeconds" | "checkMaxSeconds" | "measureLatencySeconds"
>;

/** The shortest wait that is real: no use asking for a reading faster than one takes. */
export function floorSeconds(params: CheckPaceParams): number {
  return Math.max(params.checkMinSeconds, params.measureLatencySeconds + MEASURE_GAP_SECONDS);
}

function clamp(value: number, params: CheckPaceParams): number {
  return Math.round(Math.min(params.checkMaxSeconds, Math.max(params.checkMinSeconds, value)));
}

/**
 * Seconds between the start of one measurement and the start of the next, for an account `distance` pp below its
 * exit that rises `ratePerMinute` pp/min (null = no history). Far away (25 pp or more, below 60% with the 85%
 * threshold): the maximum. 10 to 25 pp away (60 to 75%): 2 min. Closer: from 60 s down to the minimum at the exit.
 * Whatever the distance, never so long that `CHECKS_BEFORE_EXIT` readings do not fit before the exit at the current rate.
 */
export function intervalByDistance(
  distance: number,
  ratePerMinute: number | null,
  params: CheckPaceParams,
): number {
  if (distance <= 0) return params.checkMinSeconds;
  let byDistance: number;
  if (distance >= IDLE_DISTANCE_PERCENT) byDistance = params.checkMaxSeconds;
  else if (distance >= CLOSE_DISTANCE_PERCENT) byDistance = MIDDLE_BAND_SECONDS;
  else {
    byDistance =
      params.checkMinSeconds +
      (CLOSE_BAND_SECONDS - params.checkMinSeconds) * (distance / CLOSE_DISTANCE_PERCENT);
  }
  const byRate =
    ratePerMinute !== null && ratePerMinute > 0
      ? (distance / ratePerMinute) * (SECONDS_PER_MINUTE / CHECKS_BEFORE_EXIT)
      : Number.POSITIVE_INFINITY;
  return clamp(Math.min(byDistance, byRate), params);
}

/**
 * Minutes until the next reading of the active account is in hand: the wait the pace asks for (no shorter than a
 * measurement takes) plus that measurement itself. The projection uses it: an account that would reach its exit
 * before this is moved now, not after.
 */
export function lookaheadMinutes(
  distance: number,
  ratePerMinute: number | null,
  params: CheckPaceParams,
): number {
  const wait = Math.max(intervalByDistance(distance, ratePerMinute, params), floorSeconds(params));
  return (wait + params.measureLatencySeconds) / SECONDS_PER_MINUTE;
}
