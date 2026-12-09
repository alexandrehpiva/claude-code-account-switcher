// Heartbeat of the scheduled monitor: every launchd tick, even one that exits early because the next check is not
// due, stamps `lastTickAt`. A long silence (a stopped agent, a sleeping Mac, a crash loop) is then visible: the
// first tick after it writes an `auto.gap` event and a log line, and `cca auto status` warns while it lasts.
import type { CcaPaths } from "../core/paths.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import type { AutoConfig } from "./auto-config.js";
import { AutoStateStore } from "./auto-state.js";
import { describeDuration } from "./smart-swap.js";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
/** A silence shorter than this (s) is never a gap, whatever the check interval. */
export const GAP_MIN_SECONDS = 10 * SECONDS_PER_MINUTE;
/** A silence is a gap beyond this many `checkMaxSeconds`. */
export const GAP_CHECK_MAX_FACTOR = 3;

/** Silence (s) beyond which the monitor counts as stopped: the larger of 10 min and 3 x `checkMaxSeconds`. */
export function gapLimitSeconds(config: Pick<AutoConfig, "checkMaxSeconds">): number {
  return Math.max(GAP_MIN_SECONDS, GAP_CHECK_MAX_FACTOR * config.checkMaxSeconds);
}

export interface TickGap {
  readonly gapSeconds: number;
  readonly previousTickAt: string;
}

/**
 * Stamps this tick and reports the gap since the previous one when it is over the limit. A single cheap write
 * under the state-file lock; it measures nothing. The gap is also appended to `events.jsonl` as `auto.gap`.
 */
export async function recordTick(paths: CcaPaths, config: AutoConfig, now: Date): Promise<TickGap | null> {
  const store = new AutoStateStore(paths.autoStateFile);
  const { lastTickAt } = await store.load();
  await store.update({ lastTickAt: now.toISOString() });
  if (lastTickAt === null) return null;
  const gapSeconds = Math.round((now.getTime() - Date.parse(lastTickAt)) / MS_PER_SECOND);
  if (gapSeconds <= gapLimitSeconds(config)) return null;
  const gap: TickGap = { gapSeconds, previousTickAt: lastTickAt };
  await new EventLog(paths.eventsFile).append(gapEvent(config, now, gap));
  return gap;
}

export function gapLine(gap: TickGap): string {
  return `gap: the monitor did not tick for ${describeDuration(gap.gapSeconds * MS_PER_SECOND)} (previous tick at ${gap.previousTickAt}); no measurement was taken in between.`;
}

function gapEvent(config: AutoConfig, at: Date, gap: TickGap): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type: EventType.AutoGap,
    action: "gap",
    reason: "tick-gap",
    from: null,
    to: null,
    folder: "",
    thresholdPercent: config.thresholdPercent,
    fiveHourPercent: null,
    blocked: false,
    applied: false,
    message: gapLine(gap),
    unattended: true,
    gapSeconds: gap.gapSeconds,
    previousTickAt: gap.previousTickAt,
  };
}

export interface TickStatus {
  /** Seconds since the last scheduled tick; null = none recorded yet. */
  readonly sinceTickSeconds: number | null;
  readonly limitSeconds: number;
  /** The monitor has been silent for longer than the limit. */
  readonly silent: boolean;
}

export function tickStatus(lastTickAt: string | null, config: AutoConfig, now: Date): TickStatus {
  const limitSeconds = gapLimitSeconds(config);
  if (lastTickAt === null) return { sinceTickSeconds: null, limitSeconds, silent: false };
  const sinceTickSeconds = Math.max(0, Math.round((now.getTime() - Date.parse(lastTickAt)) / MS_PER_SECOND));
  return { sinceTickSeconds, limitSeconds, silent: sinceTickSeconds > limitSeconds };
}

/** Lines of `cca auto status` about the heartbeat. */
export function describeTickStatus(status: TickStatus): string[] {
  if (status.sinceTickSeconds === null) {
    return [
      "Last tick: none recorded yet (the schedule has not run since this version, or is not installed).",
    ];
  }
  const lines = [`Last tick: ${status.sinceTickSeconds} s ago.`];
  if (status.silent) {
    lines.push(
      `WARNING: the monitor has been silent for ${describeDuration(status.sinceTickSeconds * MS_PER_SECOND)} (limit ${describeDuration(status.limitSeconds * MS_PER_SECOND)}). Nothing is being measured or swapped; check the schedule with cca auto install-schedule.`,
    );
  }
  return lines;
}
