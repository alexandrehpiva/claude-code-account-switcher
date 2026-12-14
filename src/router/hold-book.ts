import type { AutoStateStore } from "../auto/auto-state.js";
import { nextObservedRejections, ObservedWindow } from "../auto/observed-rejection.js";
import type { AccountId, ClockPort, UsageSample } from "../core/types.js";
import type { HoldBook } from "./interceptor.js";

const READ_CACHE_MS = 5000;

/**
 * Persists the refusals the router sees in the registry auto-swap already uses (`observedRejections` of
 * `auto-state.json`, see `auto/observed-rejection.ts`), so the swap run that follows, the scheduled runs and the
 * router agree on which account is out until which reset. The registry is not duplicated here.
 */
export class AutoStateHoldBook implements HoldBook {
  private cache: { at: number; held: ReadonlySet<AccountId> } | null = null;

  constructor(
    private readonly store: AutoStateStore,
    private readonly clock: ClockPort,
  ) {}

  async record(accountId: AccountId, window: "five-hour" | "week", until: Date | null): Promise<void> {
    if (until === null || until.getTime() <= this.clock.now().getTime()) return;
    const five = window === ObservedWindow.FiveHour;
    const sample: UsageSample = {
      accountId,
      measuredAt: this.clock.now().toISOString(),
      source: "rate-limit-header",
      fiveHourPercent: five ? 100 : null,
      fiveHourResetsAt: five ? until.toISOString() : null,
      weeklyPercent: five ? null : 100,
      weeklyResetsAt: five ? null : until.toISOString(),
      blocked: true,
    };
    const now = this.clock.now();
    const previous = (await this.store.load()).observedRejections;
    const next = nextObservedRejections({
      previous,
      now,
      limitAccountId: null,
      limitResetsAt: null,
      limitWindow: null,
      thresholdPercent: 100,
      samples: [sample],
    });
    if (next.added.length > 0) await this.store.update({ observedRejections: [...next.holds] });
    this.cache = null;
  }

  async isHeld(accountId: AccountId): Promise<boolean> {
    const now = this.clock.now();
    if (this.cache === null || now.getTime() - this.cache.at > READ_CACHE_MS) {
      const state = await this.store.load();
      const held = new Set(
        state.observedRejections
          .filter((hold) => Date.parse(hold.until) > now.getTime())
          .map((hold) => hold.accountId),
      );
      this.cache = { at: now.getTime(), held };
    }
    return this.cache.held.has(accountId);
  }
}
