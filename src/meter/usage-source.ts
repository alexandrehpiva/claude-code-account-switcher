import type { AccountRecord, UsageSample } from "../core/types.js";

/**
 * Usage source for an account. `read` returns null when the source has nothing for that account (not an error);
 * it throws `UsageSourceError` when it tried and failed. The meter turns both into "not measured" without breaking status.
 */
export interface UsageSource {
  readonly kind: UsageSample["source"];
  /** true = the source runs a process (`claude`); it only runs with `status --live`. */
  readonly spawnsProcess: boolean;
  read(account: AccountRecord): Promise<UsageSample | null>;
}

/** Source failure with text that is safe to show (never passes on process output or messages). */
export class UsageSourceError extends Error {}

/** Injectable process port. The real implementation lives in `process-runner.ts`; tests use a fake. */
export interface ProcessRunner {
  run(request: ProcessRequest): Promise<string>;
}

export interface ProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}
