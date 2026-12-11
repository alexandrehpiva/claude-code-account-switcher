import type { OriginName } from "../core/origin.js";
import { SwapOutcome } from "./constants.js";
import { SwapRefusalCode } from "./errors.js";
import type { SwapOptions, SwapReport } from "./swapper.js";

const RETRY_DELAY_MS = 2000;

export interface PatientSwapOptions {
  /** Total time (ms) the swap may keep retrying a refusal for a recent slot write. 0 = one attempt. */
  readonly waitMs: number;
  /** Uses the short recent-write window (an exit that cannot wait). */
  readonly urgent?: boolean;
  readonly requestedBy?: string;
  readonly origin?: OriginName;
  /** Tests only: replaces the real wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly delayMs?: number;
}

interface Swapping {
  swap(to: string, options?: SwapOptions): Promise<SwapReport>;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Swaps, and when the swap is refused only because some Claude Code process wrote the slot a moment ago, tries
 * again until `waitMs` has passed. Open sessions rewrite the slot all the time, so a single attempt against the
 * 10 s window can be refused for as long as they are busy; every other refusal or outcome is returned at once.
 */
export async function swapPatiently(
  swapper: Swapping,
  to: string,
  options: PatientSwapOptions,
): Promise<SwapReport> {
  const sleep = options.sleep ?? realSleep;
  const delay = options.delayMs ?? RETRY_DELAY_MS;
  let waited = 0;
  for (;;) {
    const report = await swapper.swap(to, {
      waitMs: options.waitMs,
      ...(options.urgent === undefined ? {} : { urgent: options.urgent }),
      ...(options.requestedBy === undefined ? {} : { requestedBy: options.requestedBy }),
      ...(options.origin === undefined ? {} : { origin: options.origin }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
    const retryable =
      report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.RecentSlotWrite;
    if (!retryable || waited + delay > options.waitMs) return report;
    await sleep(delay);
    waited += delay;
  }
}
