import { join } from "node:path";
import type { AccountRecord, ClockPort, UsageSample } from "../core/types.js";
import { parseUsageOutput, usageLinesToSample } from "./usage-parser.js";
import { type ProcessRunner, type UsageSource, UsageSourceError } from "./usage-source.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const ENV_BINARY = "/usr/bin/env";

export interface UsageCommandSourceOptions {
  readonly runner: ProcessRunner;
  readonly clock: ClockPort;
  /** Claude Code binary (name on PATH or absolute path). */
  readonly claudeCommand: string;
  /** Base folder of the neutral folders where `claude -p /usage` runs (one per account, outside any project). */
  readonly probeDir: string;
  readonly timeoutMs?: number;
  readonly defaultTimeZone?: string;
}

/**
 * Measures usage by running `claude -p /usage` with the account's `CLAUDE_CONFIG_DIR`. It does not use the model.
 * The variable is passed through `/usr/bin/env`, so `cca` never has to read or copy `process.env`; the default-slot
 * account does not set the variable.
 */
export class UsageCommandSource implements UsageSource {
  readonly kind: UsageSample["source"] = "usage-command";
  readonly spawnsProcess = true;

  constructor(private readonly options: UsageCommandSourceOptions) {}

  async read(account: AccountRecord): Promise<UsageSample | null> {
    const environment = account.configDir === null ? [] : [`CLAUDE_CONFIG_DIR=${account.configDir}`];
    const output = await this.options.runner.run({
      command: ENV_BINARY,
      args: [...environment, this.options.claudeCommand, "-p", "/usage"],
      cwd: join(this.options.probeDir, account.id),
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: account.id,
      now: this.options.clock.now(),
      source: this.kind,
      ...(this.options.defaultTimeZone ? { defaultTimeZone: this.options.defaultTimeZone } : {}),
    });
    if (sample === null) {
      throw new UsageSourceError(`/usage answered in a format that is not recognized (${shapeOf(output)})`);
    }
    return sample;
  }
}

/** Counts only, never the text: how much the output said and how much of it looks like a usage line. */
function shapeOf(output: string): string {
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "");
  const withPercent = lines.filter((line) => /\d\s*%/.test(line)).length;
  return lines.length === 0 ? "empty output" : `${lines.length} lines, ${withPercent} with a percentage`;
}
