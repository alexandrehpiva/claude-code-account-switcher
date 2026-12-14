import { mkdir, rename, writeFile } from "node:fs/promises";
import type { IncomingHttpHeaders } from "node:http";
import { dirname, join } from "node:path";
import type { AccountId, ClockPort } from "../core/types.js";

const PREFIX = "anthropic-ratelimit-unified-";
const KEPT = ["5h-utilization", "5h-reset", "7d-utilization", "7d-reset", "status"] as const;
const MIN_GAP_MS = 10_000;

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Utilization (fraction 0..1) of the worse window in the response headers; null = the response had none. */
export function worstUtilization(headers: IncomingHttpHeaders): number | null {
  let worst: number | null = null;
  for (const name of ["5h-utilization", "7d-utilization"]) {
    const value = Number(single(headers[`${PREFIX}${name}`]));
    if (single(headers[`${PREFIX}${name}`]) !== undefined && Number.isFinite(value)) {
      worst = Math.max(worst ?? 0, value);
    }
  }
  return worst;
}

/**
 * Writes the `anthropic-ratelimit-unified-*` utilization of each answered request to
 * `meter-input/<account>.txt`, the file the cca meter already reads (`RateLimitSource`). Only the usage numbers
 * and the status: no other header, no token. At most one write per account every few seconds.
 */
export class MeterFeed {
  private readonly last = new Map<AccountId, number>();

  constructor(
    private readonly dir: string,
    private readonly clock: ClockPort,
  ) {}

  async record(accountId: AccountId, headers: IncomingHttpHeaders): Promise<void> {
    if (!/^[\w.-]+$/.test(accountId)) return;
    const now = this.clock.now().getTime();
    if (now - (this.last.get(accountId) ?? 0) < MIN_GAP_MS) return;
    const lines = KEPT.flatMap((name) => {
      const value = single(headers[`${PREFIX}${name}`]);
      return value === undefined || /[\r\n]/.test(value) ? [] : [`${PREFIX}${name}: ${value}`];
    });
    if (lines.length === 0) return;
    this.last.set(accountId, now);
    try {
      const file = join(this.dir, `${accountId}.txt`);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      await writeFile(temporary, `${lines.join("\n")}\n`, { mode: 0o600 });
      await rename(temporary, file);
    } catch {
      // The meter feed is observation only.
    }
  }
}
