import { join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountRecord, ClockPort } from "../core/types.js";
import { FilteredUsageSource } from "./filtered-source.js";
import { RateLimitSource } from "./rate-limit-source.js";
import { StatuslineSource } from "./statusline-source.js";
import { UsageCache } from "./usage-cache.js";
import { UsageCommandSource } from "./usage-command-source.js";
import { UsageMeter } from "./usage-meter.js";
import type { ProcessRunner } from "./usage-source.js";

const STATUSLINE_MAX_AGE_MS = 2 * 60_000;
/** The router rewrites the header capture on every answered request: a capture older than this is stale. */
const RATE_LIMIT_MAX_AGE_MS = 10 * 60_000;

export interface DefaultMeterOptions {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly runner: ProcessRunner;
  /** Claude Code binary, used only for live measurement. */
  readonly claudeCommand: string;
  readonly timeZone: string;
  /** Statusline `limit-guard` folder; defaults to `<userHome>/.claude/limit-guard`. */
  readonly limitGuardDir?: string;
  /** Accounts where `claude -p /usage` applies. Default: all. Accounts outside this set only use the cache and files. */
  readonly commandApplies?: (account: AccountRecord) => boolean;
}

/** Default cca meter: statusline, rate-limit headers from a file, and `claude -p /usage` (live only). */
export function createDefaultMeter(options: DefaultMeterOptions): UsageMeter {
  const { paths, clock } = options;
  const command = new UsageCommandSource({
    runner: options.runner,
    clock,
    claudeCommand: options.claudeCommand,
    probeDir: join(paths.home, "usage-probe"),
    defaultTimeZone: options.timeZone,
  });
  return new UsageMeter({
    clock,
    cache: new UsageCache(join(paths.home, "usage-cache.json"), clock),
    sources: [
      new StatuslineSource({
        limitGuardDir: options.limitGuardDir ?? join(paths.userHome, ".claude", "limit-guard"),
        clock,
        // A reading that comes from a file must be recent to count as a measurement of an account that is being
        // watched closely: two minutes, not the ten of a status screen.
        maxAgeMs: STATUSLINE_MAX_AGE_MS,
      }),
      new RateLimitSource({
        clock,
        fileFor: (account) => join(paths.home, "meter-input", `${account.id}.txt`),
        maxAgeMs: RATE_LIMIT_MAX_AGE_MS,
      }),
      options.commandApplies === undefined
        ? command
        : new FilteredUsageSource(command, options.commandApplies),
    ],
  });
}
