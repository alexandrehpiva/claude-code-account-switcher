import type { IncomingHttpHeaders } from "node:http";

const STATUS_HEADER = "anthropic-ratelimit-unified-status";
const CLAIM_HEADER = "anthropic-ratelimit-unified-representative-claim";
const RESET_HEADER = "anthropic-ratelimit-unified-reset";
const HTTP_TOO_MANY_REQUESTS = 429;
const MS_PER_SECOND = 1000;

/** PLAN windows that block the whole account (the ones of `/usage`). `seven_day_opus` and the like, and `overage`, are left out. */
export const PlanWindow = { FiveHour: "five_hour", SevenDay: "seven_day" } as const;
export type PlanWindow = (typeof PlanWindow)[keyof typeof PlanWindow];

const ALLOWING_STATUSES: readonly string[] = ["allowed", "allowed_warning"];

export interface PlanLimitSignal {
  readonly window: PlanWindow;
  /** When the window resets (`...-unified-reset` header, epoch in seconds); null = not reported. */
  readonly resetsAt: Date | null;
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function windowOf(claim: string | undefined): PlanWindow | null {
  if (claim === PlanWindow.FiveHour) return PlanWindow.FiveHour;
  if (claim === PlanWindow.SevenDay) return PlanWindow.SevenDay;
  return null;
}

/**
 * Is the response an Anthropic "plan limit"? YES only with HTTP 429 AND the `representative-claim` header of the
 * unified window pointing to `five_hour` or `seven_day` AND the unified status, when present, being something other
 * than allowed/allowed_warning. It is the same criterion Claude Code itself uses to tell the plan limit
 * ("rate_limit") from a burst ("may be a temporary capacity problem", without these headers). A burst 429, a 5xx and
 * any other status give null. Structured fields only; the error text is never read.
 */
export function readPlanLimit(status: number, headers: IncomingHttpHeaders): PlanLimitSignal | null {
  if (status !== HTTP_TOO_MANY_REQUESTS) return null;
  const window = windowOf(single(headers[CLAIM_HEADER]));
  if (window === null) return null;
  const unified = single(headers[STATUS_HEADER]);
  if (unified !== undefined && ALLOWING_STATUSES.includes(unified)) return null;
  const epoch = Number(single(headers[RESET_HEADER]));
  const resetsAt = Number.isFinite(epoch) && epoch > 0 ? new Date(epoch * MS_PER_SECOND) : null;
  return { window, resetsAt };
}
