import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { AccountRecord, ClockPort, UsageSample } from "../core/types.js";
import { isNotFound } from "../registry/atomic-file.js";
import { type UsageSource, UsageSourceError } from "./usage-source.js";

const MS_PER_SECOND = 1000;
const DEFAULT_MAX_AGE_MS = 10 * 60_000;

const windowSchema = z
  .object({ used_percentage: z.number().optional(), resets_at: z.number().optional() })
  .optional();

/** Cache da statusline do `session-limit-guard` (`<sessão>.json`): `{ts, rate_limits:{five_hour, seven_day}}`. */
const cacheSchema = z.object({
  ts: z.number(),
  rate_limits: z.object({ five_hour: windowSchema, seven_day: windowSchema }).optional(),
});

export interface StatuslineSourceOptions {
  /** Pasta `limit-guard` (normalmente `<home>/.claude/limit-guard`). */
  readonly limitGuardDir: string;
  readonly clock: ClockPort;
  /** Cache mais velho que isto é ignorado (padrão 10 min, o mesmo "fresco" do limit_guard.py). */
  readonly maxAgeMs?: number;
}

/**
 * Lê o uso gravado pela statusline do `session-limit-guard`. O hook grava sempre em `~/.claude/limit-guard`,
 * qualquer que seja a pasta da sessão, então o dado só pode ser atribuído à conta do slot padrão (configDir nulo);
 * para as outras contas a fonte devolve null.
 */
export class StatuslineSource implements UsageSource {
  readonly kind: UsageSample["source"] = "statusline";
  readonly spawnsProcess = false;

  constructor(private readonly options: StatuslineSourceOptions) {}

  async read(account: AccountRecord): Promise<UsageSample | null> {
    if (account.configDir !== null) return null;
    const newest = await this.newestFreshCache();
    if (newest === null) return null;
    const five = newest.rate_limits?.five_hour;
    const seven = newest.rate_limits?.seven_day;
    if (five === undefined && seven === undefined) return null;
    const fiveHourPercent = five?.used_percentage ?? null;
    const weeklyPercent = seven?.used_percentage ?? null;
    return {
      accountId: account.id,
      measuredAt: new Date(newest.ts * MS_PER_SECOND).toISOString(),
      source: this.kind,
      fiveHourPercent,
      fiveHourResetsAt: toIso(five?.resets_at),
      weeklyPercent,
      weeklyResetsAt: toIso(seven?.resets_at),
      blocked: (fiveHourPercent ?? 0) >= 100 || (weeklyPercent ?? 0) >= 100,
    };
  }

  private async newestFreshCache(): Promise<z.infer<typeof cacheSchema> | null> {
    let names: string[];
    try {
      names = (await readdir(this.options.limitGuardDir)).filter((name) => name.endsWith(".json"));
    } catch (error) {
      if (isNotFound(error)) return null;
      throw new UsageSourceError("não consegui listar o cache da statusline");
    }
    const maxAge = this.options.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
    const nowMs = this.options.clock.now().getTime();
    let newest: z.infer<typeof cacheSchema> | null = null;
    for (const name of names) {
      const parsed = await readCache(join(this.options.limitGuardDir, name));
      if (parsed === null || nowMs - parsed.ts * MS_PER_SECOND > maxAge) continue;
      if (newest === null || parsed.ts > newest.ts) newest = parsed;
    }
    return newest;
  }
}

async function readCache(file: string): Promise<z.infer<typeof cacheSchema> | null> {
  try {
    const parsed = cacheSchema.safeParse(JSON.parse(await readFile(file, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toIso(epochSeconds: number | undefined): string | null {
  return epochSeconds === undefined ? null : new Date(epochSeconds * MS_PER_SECOND).toISOString();
}
