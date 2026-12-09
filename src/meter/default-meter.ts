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

export interface DefaultMeterOptions {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly runner: ProcessRunner;
  /** Binário do Claude Code, usado só quando a medição é ao vivo. */
  readonly claudeCommand: string;
  readonly timeZone: string;
  /** Pasta `limit-guard` da statusline; padrão `<userHome>/.claude/limit-guard`. */
  readonly limitGuardDir?: string;
  /** Contas em que o `claude -p /usage` vale. Padrão: todas. Contas fora daqui ficam só com cache e arquivos. */
  readonly commandApplies?: (account: AccountRecord) => boolean;
}

/** Medidor padrão do cca: statusline, cabeçalhos de limite em arquivo e `claude -p /usage` (só ao vivo). */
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
      }),
      new RateLimitSource({
        clock,
        fileFor: (account) => join(paths.home, "meter-input", `${account.id}.txt`),
      }),
      options.commandApplies === undefined
        ? command
        : new FilteredUsageSource(command, options.commandApplies),
    ],
  });
}
