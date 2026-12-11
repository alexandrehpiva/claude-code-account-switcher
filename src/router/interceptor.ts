import type { AccountId, ClockPort } from "../core/types.js";
import type { InterceptorConfig } from "./router-config.js";

const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
/** After a swap that did not happen, requests go straight to Anthropic for this long before another swap is tried. */
export const SWAP_FAILURE_COOLDOWN_MS = MS_PER_MINUTE;
/** After a preventive request, the next one waits this long (the cca run is heavy: it measures every account). */
export const PREVENTIVE_COOLDOWN_MS = 2 * MS_PER_MINUTE;
/** Hold kept in memory when the 429 did not say when the window resets. */
const UNKNOWN_RESET_HOLD_MS = 5 * MS_PER_MINUTE;
const FRACTION_TO_PERCENT = 100;

/** What running the swap produced. The router never reads tokens: only the outcome of `cca auto`. */
export interface SwapAttempt {
  /** Outcome of the swap itself (`committed`, `refused`...), or null when no swap was attempted. */
  readonly outcome: string | null;
  readonly journalId: string | null;
  /** Short reason without secrets, for the log. */
  readonly detail: string;
}

/** Runs the swap decision of cca (`cca auto --unattended --apply --limit-hit`) and reports what happened. */
export interface SwapTrigger {
  run(): Promise<SwapAttempt>;
}

/** Which window of an account was refused and until when. Persisted in the same registry auto-swap reads. */
export interface HoldBook {
  record(accountId: AccountId, window: "five-hour" | "week", until: Date | null): Promise<void>;
  isHeld(accountId: AccountId): Promise<boolean>;
}

export interface Alerter {
  /** Tells the owner once per `key` (a repeated key is dropped). */
  once(key: string, text: string): Promise<void>;
}

/** What the interceptor needs to know about the world, injected so it can be tested without a server. */
export interface InterceptorDeps {
  readonly clock: ClockPort;
  readonly config: InterceptorConfig;
  readonly swap: SwapTrigger;
  readonly holds: HoldBook;
  readonly alert: Alerter;
  /** Active account of the slot, read fresh (it changes when a swap commits). */
  readonly activeAccount: () => Promise<AccountId | null>;
  /** Called after a swap, so cached credentials and the active account are read again. */
  readonly invalidate: () => void;
  readonly log: (event: InterceptorEvent) => void;
  /** Tests only. Default: setTimeout. */
  readonly sleep?: (ms: number) => Promise<void>;
}

export const InterceptorEventKind = {
  Held: "held",
  SwapStarted: "swap-started",
  SwapDone: "swap-done",
  SwapFailed: "swap-failed",
  Released: "released",
  QueueTimeout: "queue-timeout",
  QueueFull: "queue-full",
  GaveUp: "gave-up",
  Preventive: "preventive",
} as const;
export type InterceptorEventKind = (typeof InterceptorEventKind)[keyof typeof InterceptorEventKind];

export interface InterceptorEvent {
  readonly kind: InterceptorEventKind;
  readonly account?: AccountId | null;
  readonly detail?: string;
  readonly journalId?: string | null;
  readonly waited?: number;
}

/** How a request may proceed after the gate. */
export const Admission = {
  /** Send as it is. */
  Go: "go",
  /** The slot changed account while it waited: send with the credential now in the slot. */
  GoWithNewCredential: "go-new-credential",
} as const;
export type Admission = (typeof Admission)[keyof typeof Admission];

export const PlanLimitVerdict = { Retry: "retry", GiveUp: "give-up" } as const;
export type PlanLimitVerdict = (typeof PlanLimitVerdict)[keyof typeof PlanLimitVerdict];

interface Flight {
  readonly promise: Promise<boolean>;
  /** The account whose limit started it: only its requests wait. */
  readonly owner: AccountId;
  /** Requests wait for it only when a limit was really hit (a preventive swap does not hold anyone). */
  gating: boolean;
}

const TIMED_OUT = Symbol("timed-out");
const ABORTED = Symbol("aborted");

/**
 * The gate behind the router. One account that hit its plan limit is "held" until its window resets. While the
 * slot is being swapped, every request that would have used that account waits here, a single swap is run for all
 * of them (single flight), and when it commits they are released one at a time, a few milliseconds apart. A request
 * never waits longer than `maxWaitSeconds`: after it, it is sent anyway and Anthropic's own 429 reaches the client.
 * Everything here is in memory except the hold (written to `auto-state.json` through `HoldBook`) and the swap
 * itself (run by `cca auto`, journaled as always).
 */
export class Interceptor {
  private flight: Flight | null = null;
  private cooldownUntil = 0;
  private preventiveUntil = 0;
  private nextReleaseAt = 0;
  private waiting = 0;
  private readonly memoryHolds = new Map<AccountId, number>();

  constructor(private readonly deps: InterceptorDeps) {}

  get enabled(): boolean {
    return this.deps.config.enabled;
  }

  get queued(): number {
    return this.waiting;
  }

  get swapping(): boolean {
    return this.flight !== null;
  }

  /**
   * Does the gate speak for this request? Only for the account in the slot (or one it was just refused on, whose
   * token a session may still hold), or a request whose owner is unknown. A session of another account (its own
   * CLAUDE_CONFIG_DIR) is never moved onto the slot's account.
   */
  covers(owner: AccountId | null, active: AccountId | null): boolean {
    if (!this.enabled || owner === null || owner === active) return this.enabled;
    const until = this.memoryHolds.get(owner);
    return until !== undefined && until > this.now();
  }

  /**
   * Before a request is sent: waits when a swap is in progress (or starts one when the account is held and nobody
   * did). Never throws and never waits longer than the limit.
   */
  async admit(owner: AccountId | null, startedAt: number, aborted: AbortSignal): Promise<Admission> {
    if (!this.enabled) return Admission.Go;
    if (this.flight?.gating === true) {
      if (owner !== null && owner !== this.flight.owner) return Admission.Go;
      return this.waitForSwap(startedAt, aborted, Admission.GoWithNewCredential);
    }
    if (owner === null || !(await this.isHeld(owner))) return Admission.Go;
    const active = await this.deps.activeAccount();
    if (active !== null && active !== owner) return Admission.GoWithNewCredential;
    if (this.now() < this.cooldownUntil) return Admission.Go;
    this.startSwap(owner, "held-account", true);
    return this.waitForSwap(startedAt, aborted, Admission.GoWithNewCredential);
  }

  /**
   * A response came back with a plan limit from `owner`. Records the hold, joins (or starts) the single swap and
   * says whether the request should be repeated with the credential now in the slot.
   */
  async onPlanLimit(
    owner: AccountId | null,
    window: "five-hour" | "week",
    resetsAt: Date | null,
    startedAt: number,
    aborted: AbortSignal,
  ): Promise<PlanLimitVerdict> {
    if (!this.enabled || owner === null) return PlanLimitVerdict.GiveUp;
    await this.hold(owner, window, resetsAt);
    if (this.flight === null) {
      const active = await this.deps.activeAccount();
      if (active !== null && active !== owner) {
        await this.pace();
        return PlanLimitVerdict.Retry;
      }
      if (this.now() < this.cooldownUntil) return PlanLimitVerdict.GiveUp;
      this.startSwap(owner, "plan-limit", true);
    } else {
      this.flight.gating = true;
    }
    const outcome = await this.waitForSwap(
      startedAt,
      aborted,
      PlanLimitVerdict.Retry,
      PlanLimitVerdict.GiveUp,
    );
    if (outcome === PlanLimitVerdict.GiveUp)
      this.deps.log({ kind: InterceptorEventKind.GaveUp, account: owner });
    return outcome;
  }

  /** A successful response carried the utilization of `owner`: asks for the swap before the 429 when it is at the edge. */
  onUtilization(owner: AccountId | null, utilizationFraction: number | null): void {
    if (!this.enabled || owner === null || utilizationFraction === null) return;
    if (utilizationFraction * FRACTION_TO_PERCENT < this.deps.config.preventivePercent) return;
    if (this.flight !== null || this.now() < this.preventiveUntil || this.now() < this.cooldownUntil) return;
    this.preventiveUntil = this.now() + PREVENTIVE_COOLDOWN_MS;
    this.deps.log({
      kind: InterceptorEventKind.Preventive,
      account: owner,
      detail: `${Math.round(utilizationFraction * FRACTION_TO_PERCENT)}%`,
    });
    this.startSwap(owner, "preventive", false);
  }

  private now(): number {
    return this.deps.clock.now().getTime();
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async isHeld(owner: AccountId): Promise<boolean> {
    const until = this.memoryHolds.get(owner);
    if (until !== undefined && until > this.now()) return true;
    try {
      return await this.deps.holds.isHeld(owner);
    } catch {
      return false;
    }
  }

  private async hold(owner: AccountId, window: "five-hour" | "week", resetsAt: Date | null): Promise<void> {
    this.memoryHolds.set(owner, resetsAt?.getTime() ?? this.now() + UNKNOWN_RESET_HOLD_MS);
    try {
      await this.deps.holds.record(owner, window, resetsAt);
    } catch {
      // The in-memory hold stands; the registry is shared state, losing a write must not break the request.
    }
  }

  /** Single flight: the swap is started once; everyone else joins the same promise. */
  private startSwap(owner: AccountId, reason: string, gating: boolean): void {
    if (this.flight !== null) return;
    this.deps.log({ kind: InterceptorEventKind.SwapStarted, account: owner, detail: reason });
    const promise = (async (): Promise<boolean> => {
      let attempt: SwapAttempt;
      try {
        attempt = await this.deps.swap.run();
      } catch {
        attempt = { outcome: null, journalId: null, detail: "the swap run failed to start" };
      }
      this.deps.invalidate();
      const active = await this.deps.activeAccount().catch(() => null);
      const moved = active !== null && active !== owner && !(await this.isHeld(active));
      if (moved) {
        this.cooldownUntil = 0;
        this.deps.log({
          kind: InterceptorEventKind.SwapDone,
          account: active,
          journalId: attempt.journalId,
          detail: attempt.detail,
        });
        return true;
      }
      if (gating || this.flight?.gating === true) {
        this.cooldownUntil = this.now() + SWAP_FAILURE_COOLDOWN_MS;
      }
      this.deps.log({
        kind: InterceptorEventKind.SwapFailed,
        account: owner,
        journalId: attempt.journalId,
        detail: attempt.detail,
      });
      if (this.flight?.gating === true || gating) await this.tellOwner(owner, attempt);
      return false;
    })().finally(() => {
      this.flight = null;
    });
    this.flight = { promise, gating, owner };
  }

  private async tellOwner(owner: AccountId, attempt: SwapAttempt): Promise<void> {
    const until = this.memoryHolds.get(owner);
    const key = `${owner}|${until ?? "?"}`;
    const text =
      attempt.outcome === null || attempt.outcome === "noop"
        ? `Estourou o limite da conta ${owner} e não achei outra com folga para trocar. Os agentes vão receber o erro de limite até uma voltar.`
        : `Estourou o limite da conta ${owner} e a troca de conta falhou (${attempt.outcome}). Os agentes vão receber o erro de limite.`;
    try {
      await this.deps.alert.once(key, text);
    } catch {
      // Telling the owner is best effort; the requests are answered either way.
    }
  }

  /**
   * Waits for the swap in progress, up to the limit counted from `startedAt`. Returns `onSuccess` when it moved the
   * slot, `onFailure` when it did not, timed out, the queue is full or the client went away.
   */
  private async waitForSwap<S, F = Admission>(
    startedAt: number,
    aborted: AbortSignal,
    onSuccess: S,
    onFailure: F = Admission.Go as F,
  ): Promise<S | F> {
    const flight = this.flight;
    if (flight === null) return onSuccess;
    if (this.waiting >= this.deps.config.maxQueued) {
      this.deps.log({ kind: InterceptorEventKind.QueueFull });
      return onFailure;
    }
    this.waiting += 1;
    const waitedFrom = this.now();
    try {
      const remaining = Math.max(0, startedAt + this.deps.config.maxWaitSeconds * MS_PER_SECOND - this.now());
      const result = await this.race(flight.promise, remaining, aborted);
      if (result === TIMED_OUT) {
        this.deps.log({ kind: InterceptorEventKind.QueueTimeout, waited: this.now() - waitedFrom });
        return onFailure;
      }
      if (result === ABORTED || result === false) return onFailure;
      await this.pace();
      this.deps.log({ kind: InterceptorEventKind.Released, waited: this.now() - waitedFrom });
      return onSuccess;
    } finally {
      this.waiting -= 1;
    }
  }

  private async race(
    promise: Promise<boolean>,
    ms: number,
    aborted: AbortSignal,
  ): Promise<boolean | typeof TIMED_OUT | typeof ABORTED> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), ms);
    });
    const gone = new Promise<typeof ABORTED>((resolve) => {
      onAbort = () => resolve(ABORTED);
      if (aborted.aborted) resolve(ABORTED);
      else aborted.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([promise, timeout, gone]);
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) aborted.removeEventListener("abort", onAbort);
    }
  }

  /** Release slots in order of wake-up: each one `releaseSpacingMs` after the previous one. */
  private async pace(): Promise<void> {
    const spacing = this.deps.config.releaseSpacingMs;
    if (spacing === 0) return;
    const now = this.now();
    const slot = Math.max(now, this.nextReleaseAt);
    this.nextReleaseAt = slot + spacing;
    if (slot > now) await this.sleep(slot - now);
  }
}
