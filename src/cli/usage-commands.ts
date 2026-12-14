import type { Command } from "commander";
import { z } from "zod";
import { failCommand } from "../app/errors.js";
import { ErrorCode } from "../core/error-codes.js";
import { type CcaEnv, resolvePaths } from "../core/paths.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { isValidTimeZone } from "../meter/time.js";
import { EMPTY_REGISTRY, RegistryStore } from "../registry/store.js";
import { UserFacingError } from "../registry/user-error.js";
import { DEFAULT_WINDOW_DAYS } from "../usage/constants.js";
import { usageTokens } from "../usage/index.js";
import { renderUsageTokens } from "../usage/render.js";
import { dayFormatter } from "../usage/report.js";

const JSON_INDENT = 2;
const MS_PER_DAY = 86_400_000;
const UNEXPECTED_ERROR = "Something unexpected happened. No file was changed beyond what was said above.";

export interface UsageCliDeps {
  readonly env?: CcaEnv;
  readonly clock?: ClockPort;
  readonly io?: { out(text: string): void; err(text: string): void };
  readonly setExitCode?: (code: number) => void;
  /** Tests only: the zone days are counted in. Default: this computer's. */
  readonly timeZone?: string;
}

interface TokensOptions {
  from?: string;
  to?: string;
  timezone?: string;
  scan?: boolean;
  json?: boolean;
}

const defaultIo = {
  out: (text: string) => process.stdout.write(`${text}\n`),
  err: (text: string) => process.stderr.write(`${text}\n`),
};

function parseDay(value: string, flag: string): string {
  const parsed = z.iso.date().safeParse(value);
  if (!parsed.success)
    throw new UserFacingError(`${flag} must be a day like 2026-12-31.`, ErrorCode.InvalidValue);
  return parsed.data;
}

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * `cca usage tokens`: adds up the tokens Claude Code recorded on this computer, per day, model and account, from the
 * local session files (only counters and metadata are read). Which account each response belongs to is `recorded`
 * (measured) or `timeline` (estimated from the swap journal); the rest is `unknown`.
 */
export function registerUsageCommands(program: Command, deps: UsageCliDeps = {}): void {
  const io = deps.io ?? defaultIo;
  const clock = deps.clock ?? systemClock;
  const usage = program
    .command("usage")
    .description("Token usage counted from the local Claude Code records.");

  usage
    .command("tokens")
    .description(
      "Tokens per day, model and account from the local session records, with how sure each account is.",
    )
    .option("--from <day>", "first day, like 2026-12-01 (default: 30 days up to --to)")
    .option("--to <day>", "last day, inclusive (default: today)")
    .option("--timezone <zone>", "IANA time zone the days are counted in (default: this computer's)")
    .option("--no-scan", "report from the cache without reading the session files")
    .option("--json", "stable JSON output")
    .action(async (options: TokensOptions) => {
      try {
        const timeZone =
          options.timezone ?? deps.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (!isValidTimeZone(timeZone))
          throw new UserFacingError(`${timeZone} is not a time zone.`, ErrorCode.InvalidValue);
        const today = dayFormatter(timeZone)(clock.now().getTime());
        const to = options.to === undefined ? today : parseDay(options.to, "--to");
        const from =
          options.from === undefined
            ? shiftDay(to, 1 - DEFAULT_WINDOW_DAYS)
            : parseDay(options.from, "--from");
        if (from > to) throw new UserFacingError("--from is after --to.", ErrorCode.InvalidValue);
        const paths = resolvePaths(deps.env);
        const registry = await new RegistryStore(paths.registryFile).load().catch(() => EMPTY_REGISTRY);
        const report = await usageTokens({
          paths,
          clock,
          accounts: registry.accounts,
          from,
          to,
          timeZone,
          refresh: options.scan !== false,
        });
        io.out(options.json === true ? JSON.stringify(report, null, JSON_INDENT) : renderUsageTokens(report));
      } catch (error) {
        failCommand(
          {
            io,
            setExitCode:
              deps.setExitCode ??
              ((code) => {
                process.exitCode = code;
              }),
          },
          options.json === true,
          error,
          UNEXPECTED_ERROR,
          1,
        );
      }
    });
}
