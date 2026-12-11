// Effective headroom of an account (see docs/SMART-SWAP.md, "Effective slack"): how much it can really spend before
// ANY window stops it, combining the 5 h window and the week. Pure: no clock of its own, no disk.
import type { UsageSample } from "../core/types.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import type { AutoConfig } from "./auto-config.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;

export const Bottleneck = { FiveHour: "five-hour", Week: "week" } as const;
export type Bottleneck = (typeof Bottleneck)[keyof typeof Bottleneck];

/** `auto.json` parameters the effective slack reads. */
export type EffectiveSlackParams = Pick<AutoConfig, "weekPerFiveHourPoint" | "fiveHourRenewalMinutes">;

export interface EffectiveSlack {
  /** Headroom in 5 h points: what can be spent before the first window stops it (renewals of the 5 h window counted). */
  readonly points: number;
  /** The same headroom in the percentage of the window that binds (the week's own points when the week binds). */
  readonly slackPercent: number;
  readonly bottleneck: Bottleneck;
}

/**
 * Effective slack = min(five, weekInFive), in 5 h points, where
 * - `five` = what is left of the 5 h window (100 - used), plus one whole renewal (100) when that window resets
 *   within `fiveHourRenewalMinutes`: leftover that would be lost at the reset is spent now, and the renewed window
 *   is usable at once (use it or lose it);
 * - `weekInFive` = week left (100 - used) divided by `weekPerFiveHourPoint` (week points that one 5 h point costs):
 *   the week is a pool every 5 h point draws from, so its leftover is worth that many 5 h points.
 * A week that resets sooner than the renewal does not bind (it comes back too). Blocked, a window not measured, or
 * a reset already passed read as in `effectivePercent` (a passed reset counts as 0% used). null = not measured.
 */
export function effectiveSlack(
  sample: UsageSample,
  now: Date,
  params: EffectiveSlackParams,
): EffectiveSlack | null {
  if (blockState(sample, now).blocked) return { points: 0, slackPercent: 0, bottleneck: Bottleneck.FiveHour };
  const fiveUsed = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now);
  const weekUsed = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now);
  if (fiveUsed === null || weekUsed === null) return null;
  const fiveReset = futureMs(sample.fiveHourResetsAt, now);
  const renews =
    fiveReset !== null && fiveReset - now.getTime() <= params.fiveHourRenewalMinutes * MS_PER_MINUTE;
  const five = Math.max(0, FULL_PERCENT - fiveUsed) + (renews ? FULL_PERCENT : 0);
  const weekLeft = Math.max(0, FULL_PERCENT - weekUsed);
  const weekInFive = weekLeft / Math.max(params.weekPerFiveHourPoint, Number.EPSILON);
  if (weekInFive < five) return { points: weekInFive, slackPercent: weekLeft, bottleneck: Bottleneck.Week };
  return { points: five, slackPercent: Math.min(FULL_PERCENT, five), bottleneck: Bottleneck.FiveHour };
}

function futureMs(resetsAt: string | null, now: Date): number | null {
  if (resetsAt === null) return null;
  const at = Date.parse(resetsAt);
  return at > now.getTime() ? at : null;
}

/**
 * Week points that one 5 h point cost, learned from an account's own measurements: over pairs inside the same 5 h
 * period and the same week, the rise of the week divided by the rise of the 5 h window. Needs at least 10 points of
 * 5 h rise in total (less is noise at integer granularity); null = not enough.
 */
export function learnWeekPerFiveHourPoint(history: readonly UsageSample[]): number | null {
  let five = 0;
  let week = 0;
  for (let index = 1; index < history.length; index += 1) {
    const a = history[index - 1];
    const b = history[index];
    if (a === undefined || b === undefined) continue;
    if (a.fiveHourResetsAt !== b.fiveHourResetsAt || a.weeklyResetsAt !== b.weeklyResetsAt) continue;
    if (a.fiveHourPercent === null || b.fiveHourPercent === null) continue;
    if (a.weeklyPercent === null || b.weeklyPercent === null) continue;
    const df = b.fiveHourPercent - a.fiveHourPercent;
    const dw = b.weeklyPercent - a.weeklyPercent;
    if (df <= 0 || dw < 0) continue;
    five += df;
    week += dw;
  }
  return five < 10 ? null : week / five;
}
