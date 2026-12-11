import { readFile, stat } from "node:fs/promises";
import type { AccountRecord, ClockPort, UsageSample } from "../core/types.js";
import { isNotFound } from "../registry/atomic-file.js";
import { type UsageSource, UsageSourceError } from "./usage-source.js";

const HEADER_PREFIX = "anthropic-ratelimit-unified-";
const REJECTED = "rejected";
const MS_THRESHOLD = 1e12;

export interface RateLimitSourceOptions {
  /** Input file/capture for the account (headers or events); null = nothing for this account. */
  readonly fileFor: (account: AccountRecord) => string | null;
  readonly clock: ClockPort;
  /** A capture older than this (by file time) is ignored: the router rewrites it on every answered request. */
  readonly maxAgeMs?: number;
}

interface Window {
  utilization: number | null;
  resetsAt: string | null;
}

/**
 * Reads `anthropic-ratelimit-unified-*` headers and `rate_limit_event` events from a capture file.
 * Formats (derived from the CLI binary and a transcript; not yet checked against real traffic):
 * - header line `anthropic-ratelimit-unified-5h-utilization: 0.42` (fraction 0..1),
 *   `...-5h-reset: 1765123200` (epoch in seconds), `...-7d-*`, `...-status: allowed|rejected`;
 * - JSON line `{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1765123200,
 *   "rateLimitType":"five_hour","utilization":0.97}}`.
 * The last occurrence of each field wins. If nothing is recognized, returns null.
 */
export class RateLimitSource implements UsageSource {
  readonly kind: UsageSample["source"] = "rate-limit-header";
  readonly spawnsProcess = false;

  constructor(private readonly options: RateLimitSourceOptions) {}

  async read(account: AccountRecord): Promise<UsageSample | null> {
    const file = this.options.fileFor(account);
    if (file === null) return null;
    let text: string;
    try {
      if (this.options.maxAgeMs !== undefined) {
        const age = this.options.clock.now().getTime() - (await stat(file)).mtimeMs;
        if (age > this.options.maxAgeMs) return null;
      }
      text = await readFile(file, "utf8");
    } catch (error) {
      if (isNotFound(error)) return null;
      throw new UsageSourceError("could not read the header capture");
    }
    const five: Window = { utilization: null, resetsAt: null };
    const seven: Window = { utilization: null, resetsAt: null };
    let rejected = false;
    let found = false;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.startsWith("{")) {
        const event = parseEvent(trimmed);
        if (event === null) continue;
        found = true;
        const window = event.type === "seven_day" ? seven : event.type === "five_hour" ? five : null;
        if (window !== null && event.utilization !== null) window.utilization = event.utilization;
        if (window !== null && event.resetsAt !== null) window.resetsAt = event.resetsAt;
        if (event.status === REJECTED) rejected = true;
        else if (event.status !== null) rejected = false;
        continue;
      }
      const header = parseHeader(trimmed);
      if (header === null) continue;
      found = true;
      if (header.name === "5h-utilization") five.utilization = toFraction(header.value);
      else if (header.name === "5h-reset") five.resetsAt = toIso(header.value);
      else if (header.name === "7d-utilization") seven.utilization = toFraction(header.value);
      else if (header.name === "7d-reset") seven.resetsAt = toIso(header.value);
      else if (header.name === "status") rejected = header.value.toLowerCase() === REJECTED;
    }
    if (!found) return null;
    return {
      accountId: account.id,
      measuredAt: this.options.clock.now().toISOString(),
      source: this.kind,
      fiveHourPercent: toPercent(five.utilization),
      fiveHourResetsAt: five.resetsAt,
      weeklyPercent: toPercent(seven.utilization),
      weeklyResetsAt: seven.resetsAt,
      blocked: rejected,
    };
  }
}

interface ParsedEvent {
  type: "five_hour" | "seven_day" | null;
  status: string | null;
  utilization: number | null;
  resetsAt: string | null;
}

function parseEvent(line: string): ParsedEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== "rate_limit_event") return null;
  const info = isRecord(value.rate_limit_info) ? value.rate_limit_info : value;
  const rateLimitType = info.rateLimitType;
  return {
    type: rateLimitType === "seven_day" ? "seven_day" : rateLimitType === "five_hour" ? "five_hour" : null,
    status: typeof info.status === "string" ? info.status : null,
    utilization: typeof info.utilization === "number" ? info.utilization : null,
    resetsAt: toIso(info.resetsAt),
  };
}

function parseHeader(line: string): { name: string; value: string } | null {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const name = line.slice(0, colon).trim().toLowerCase();
  if (!name.startsWith(HEADER_PREFIX)) return null;
  return { name: name.slice(HEADER_PREFIX.length), value: line.slice(colon + 1).trim() };
}

function toFraction(value: string): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function toPercent(fraction: number | null): number | null {
  return fraction === null ? null : Math.min(100, Math.round(fraction * 1000) / 10);
}

/** Epoch (seconds or milliseconds, number or text) or ISO date. Anything else becomes null. */
function toIso(value: unknown): string | null {
  if (
    typeof value === "number" ||
    (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value)))
  ) {
    const number = Number(value);
    return new Date(number >= MS_THRESHOLD ? number : number * 1000).toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
