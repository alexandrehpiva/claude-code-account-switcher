import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoConfig, defaultAutoConfig } from "../src/auto/auto-config.js";
import { RunLock } from "../src/auto/run-lock.js";
import {
  type AttemptRecord,
  DeliveryCode,
  type DeliveryParams,
  type DeliveryResult,
  deliverSwap,
  deliveryCodeOf,
  isUrgentDecision,
  MAX_OVERWRITE_RETRIES,
  retryDelayMs,
  SWAP_MAX_ATTEMPTS,
  SWAP_RETRY_DELAY_MS,
  type WaitRecord,
} from "../src/auto/swap-delivery.js";
import { UnattendedReason } from "../src/auto/unattended-decision.js";
import { SwapOutcome, SwapStep } from "../src/swap/constants.js";
import { SwapRefusalCode, type SwapRefusalCodeName } from "../src/swap/errors.js";
import type { SwapReport } from "../src/swap/swapper.js";
import { MutableClock } from "./swap-helpers.js";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const URGENT = { from: "a", to: "b", reason: UnattendedReason.ExitThreshold } as const;
const NON_URGENT = { from: "a", to: "b", reason: UnattendedReason.ReturnPreferred } as const;

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

function report(outcome: string, extra: Partial<SwapReport> = {}): SwapReport {
  return {
    outcome: outcome as SwapReport["outcome"],
    journalId: null,
    from: "a",
    to: "b",
    messages: [outcome],
    ...extra,
  };
}
const refusedRecent = (): SwapReport =>
  report(SwapOutcome.Refused, { refusalCode: SwapRefusalCode.RecentSlotWrite });
const refusedBusy = (): SwapReport => report(SwapOutcome.Refused, { refusalCode: SwapRefusalCode.LockBusy });
const overwritten = (): SwapReport =>
  report(SwapOutcome.RolledBack, { failedStep: SwapStep.Verify, slotOverwritten: true });
const committed = (): SwapReport => report(SwapOutcome.Committed, { journalId: "j1" });

interface SwapCall {
  readonly to: string;
  readonly urgent: boolean;
  readonly waitMs: number;
}

/** Scripted swapper: answers with the queued reports (the last one repeats) and records every call. */
class ScriptedSwapper {
  readonly calls: SwapCall[] = [];
  active: string | null = "a";
  constructor(
    private readonly script: SwapReport[],
    private readonly onCall: (index: number) => void | Promise<void> = () => undefined,
  ) {}
  async swap(to: string, options: { urgent: boolean; waitMs: number }): Promise<SwapReport> {
    this.calls.push({ to, urgent: options.urgent, waitMs: options.waitMs });
    await this.onCall(this.calls.length);
    const next = this.script[Math.min(this.calls.length, this.script.length) - 1] ?? committed();
    if (next.outcome === SwapOutcome.Committed) this.active = to;
    return next;
  }
  async loadState(): Promise<{ activeAccountId: string | null }> {
    return { activeAccountId: this.active };
  }
}

interface Harness {
  readonly clock: MutableClock;
  readonly sleeps: number[];
  readonly attempts: AttemptRecord[];
  readonly waits: WaitRecord[];
  readonly file: string;
  params(
    swapper: ScriptedSwapper,
    decision?: DeliveryParams["decision"],
    config?: Partial<AutoConfig>,
  ): DeliveryParams;
}

async function harness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "cca-delivery-"));
  temporaryDirs.push(root);
  const clock = new MutableClock(NOW);
  const file = join(root, "auto-run.lock");
  const sleeps: number[] = [];
  const attempts: AttemptRecord[] = [];
  const waits: WaitRecord[] = [];
  return {
    clock,
    sleeps,
    attempts,
    waits,
    file,
    params: (swapper, decision = URGENT, config = {}) => ({
      swapper,
      decision,
      config: { ...defaultAutoConfig(), ...config },
      clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock.advance(ms);
      },
      lock: new RunLock({ file, clock, staleMs: 600_000 }),
      holder: "test",
      origin: "scheduled",
      pollMs: 250,
      onAttempt: async (record) => void attempts.push(record),
      onWait: async (record) => void waits.push(record),
    }),
  };
}

function swapped(result: DeliveryResult) {
  if (result.kind !== "swapped") throw new Error(`expected a delivered swap, got ${result.kind}`);
  return result;
}

describe("swap delivery: which exits are urgent", () => {
  it("given every decision reason, when classified, then exactly blocked, all-spent, ceiling, projected, threshold and unmeasured are urgent", () => {
    // Given
    const reasons = Object.values(UnattendedReason);
    // When
    const urgent = reasons.filter((reason) => isUrgentDecision({ reason }));
    // Then
    expect(urgent.sort()).toEqual(
      [
        UnattendedReason.ExitAllSpent,
        UnattendedReason.ExitBlocked,
        UnattendedReason.ExitCeiling,
        UnattendedReason.ExitProjected,
        UnattendedReason.ExitThreshold,
        UnattendedReason.ExitUnmeasured,
      ].sort(),
    );
  });
});

describe("swap delivery: backoff and result codes", () => {
  it("given the defaults, when computing the waits, then they grow from 2 s to 5 s and stay there, with no jitter", () => {
    // When
    const delays = [1, 2, 3, 4, 5, 6].map((attempt) => retryDelayMs(attempt, 2000, 5000));
    // Then
    expect(delays).toEqual([2000, 3000, 4500, 5000, 5000, 5000]);
  });

  it.each<[string, SwapReport, string]>([
    ["committed", committed(), DeliveryCode.Committed],
    ["noop", report(SwapOutcome.Noop), DeliveryCode.Noop],
    ["recent write", refusedRecent(), DeliveryCode.RefusedRecentWrite],
    ["lock busy", refusedBusy(), DeliveryCode.RefusedLockBusy],
    ["other refusal", report(SwapOutcome.Refused), DeliveryCode.RefusedOther],
    [
      "incoherent refusal",
      report(SwapOutcome.Refused, { refusalCode: SwapRefusalCode.IncoherentSlot as SwapRefusalCodeName }),
      DeliveryCode.RefusedOther,
    ],
    ["overwritten", overwritten(), DeliveryCode.RolledBackOverwritten],
    ["rolled back", report(SwapOutcome.RolledBack), DeliveryCode.RolledBack],
    ["restore failed", report(SwapOutcome.RestoreFailed), DeliveryCode.RestoreFailed],
    ["restored", report(SwapOutcome.Restored), DeliveryCode.RefusedOther],
  ])("given a %s report, when coded, then the stable code is %s", (_name, input, code) => {
    expect(deliveryCodeOf(input)).toBe(code);
  });
});

describe("swap delivery: persistence of an urgent swap", () => {
  it("given an urgent swap refused five times for a recent write, when it keeps trying, then it commits on the sixth with growing waits and the short window", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([...Array.from({ length: 5 }, refusedRecent), committed()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.report.outcome).toBe(SwapOutcome.Committed);
    expect(result.attempts).toBe(6);
    expect(result.persistent).toBe(true);
    expect(result.deadlineHit).toBe(false);
    expect(h.sleeps).toEqual([2000, 3000, 4500, 5000, 5000]);
    expect(swapper.calls.every((call) => call.urgent && call.waitMs > 0)).toBe(true);
    expect(result.elapsedMs).toBe(19_500);
  });

  it("given a long storm, when the log lines are written, then only the first three attempts, every tenth and the last get one", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([...Array.from({ length: 24 }, refusedRecent), committed()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.attempts).toBe(25);
    expect(h.attempts.map((record) => record.attempt)).toEqual([1, 2, 3, 10, 20, 25]);
    expect(h.attempts.at(-1)?.nextDelayMs).toBeNull();
    expect(h.attempts[0]?.nextDelayMs).toBe(2000);
  });

  it("given an urgent swap that never gets through, when five minutes pass, then it stops at the deadline, flags it and logs a bounded number of lines", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedRecent()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.deadlineHit).toBe(true);
    expect(result.report.outcome).toBe(SwapOutcome.Refused);
    expect(result.elapsedMs).toBe(300_000);
    expect(swapper.calls.length).toBeGreaterThan(50);
    expect(h.attempts.length).toBeLessThanOrEqual(12);
    expect(h.attempts.at(-1)?.attempt).toBe(swapper.calls.length);
    expect(h.sleeps.every((ms) => ms <= 5000)).toBe(true);
  });

  it("given a configured deadline of one minute and a 1 s backoff, when the swap never gets through, then it ends at one minute", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedBusy()]);
    // When
    const result = swapped(
      await deliverSwap(
        h.params(swapper, URGENT, { swapPersistMinutes: 1, swapRetryInitialMs: 1000, swapRetryMaxMs: 1000 }),
      ),
    );
    // Then
    expect(result.deadlineHit).toBe(true);
    expect(result.elapsedMs).toBe(60_000);
    expect(swapper.calls).toHaveLength(61);
  });

  it("given an urgent swap refused because another swap holds the lock, when retried, then the lock-busy refusal is retried too", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedBusy(), refusedBusy(), committed()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.report.outcome).toBe(SwapOutcome.Committed);
    expect(result.attempts).toBe(3);
  });

  it("given a verification that keeps finding the slot overwritten, when retried, then it stops after the cap and is not a deadline", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([overwritten()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(swapper.calls).toHaveLength(MAX_OVERWRITE_RETRIES + 1);
    expect(result.report.outcome).toBe(SwapOutcome.RolledBack);
    expect(result.deadlineHit).toBe(false);
  });

  it("given an overwrite followed by a clean attempt, when retried, then it commits", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([overwritten(), committed()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.report.outcome).toBe(SwapOutcome.Committed);
    expect(result.attempts).toBe(2);
  });

  it.each<[string, SwapReport]>([
    ["a plain rollback", report(SwapOutcome.RolledBack)],
    ["a failed restore", report(SwapOutcome.RestoreFailed)],
    ["a refusal that is not a write or a lock", report(SwapOutcome.Refused)],
  ])("given %s, when delivered, then it is not retried", async (_name, input) => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([input]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(swapper.calls).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(result.deadlineHit).toBe(false);
  });

  it("given the first attempt commits, when delivered, then there is one attempt, one line and no wait", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([committed()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper)));
    // Then
    expect(result.attempts).toBe(1);
    expect(h.attempts.map((record) => record.code)).toEqual([DeliveryCode.Committed]);
    expect(h.sleeps).toEqual([]);
  });

  it("given the active account changing while it waits to retry, when it looks again, then it stops pushing", async () => {
    // Given a manual swap to another account lands during the first backoff
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedRecent()]);
    const params = h.params(swapper);
    const result = await deliverSwap({
      ...params,
      sleep: async (ms) => {
        await params.sleep(ms);
        swapper.active = "c";
      },
    });
    // Then
    expect(result.kind).toBe("superseded");
    expect(swapper.calls).toHaveLength(1);
    expect(h.waits.map((record) => record.code)).toEqual([DeliveryCode.RunLockSuperseded]);
  });
});

describe("swap delivery: non-urgent swaps keep the few-attempts behaviour", () => {
  it("given a non-urgent swap refused for a recent write, when delivered, then it tries four times 15 s apart with the strict window", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedRecent()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper, NON_URGENT)));
    // Then
    expect(swapper.calls).toHaveLength(SWAP_MAX_ATTEMPTS);
    expect(h.sleeps).toEqual(Array.from({ length: SWAP_MAX_ATTEMPTS - 1 }, () => SWAP_RETRY_DELAY_MS));
    expect(swapper.calls.every((call) => !call.urgent && call.waitMs === 0)).toBe(true);
    expect(result.persistent).toBe(false);
    expect(result.deadlineHit).toBe(false);
    expect(h.attempts.every((record) => record.maxAttempts === SWAP_MAX_ATTEMPTS)).toBe(true);
  });

  it("given a non-urgent swap refused because the lock is busy, when delivered, then it is not retried", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedBusy()]);
    // When
    swapped(await deliverSwap(h.params(swapper, NON_URGENT)));
    // Then
    expect(swapper.calls).toHaveLength(1);
  });

  it("given persistence turned off (0 minutes), when an urgent swap is refused, then it behaves like a non-urgent one", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([refusedRecent()]);
    // When
    const result = swapped(await deliverSwap(h.params(swapper, URGENT, { swapPersistMinutes: 0 })));
    // Then
    expect(swapper.calls).toHaveLength(SWAP_MAX_ATTEMPTS);
    expect(swapper.calls.every((call) => !call.urgent)).toBe(true);
    expect(result.persistent).toBe(false);
  });
});

async function plantHolder(file: string, pid = process.pid): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(
    file,
    JSON.stringify({ pid, token: "other-run", startedAt: NOW.toISOString(), holder: "scheduled" }),
  );
}

describe("swap delivery: single-flight across processes", () => {
  it("given the run lock held by another run that swaps meanwhile, when this one waits, then it does not attempt its own swap", async () => {
    // Given
    const h = await harness();
    await plantHolder(h.file);
    const swapper = new ScriptedSwapper([committed()]);
    const params = h.params(swapper);
    // When the holder finishes after two polls and the active account has changed
    const result = await deliverSwap({
      ...params,
      sleep: async (ms) => {
        await params.sleep(ms);
        if (h.sleeps.length === 2) {
          swapper.active = "b";
          await rm(h.file);
        }
      },
    });
    // Then
    expect(result.kind).toBe("superseded");
    expect(swapper.calls).toHaveLength(0);
    expect(h.waits.map((record) => record.code)).toEqual([
      DeliveryCode.RunLockWait,
      DeliveryCode.RunLockSuperseded,
    ]);
    expect(h.waits[0]?.message).toContain("scheduled");
  });

  it("given the holder finishing without having swapped, when this one waits, then it takes over and delivers", async () => {
    // Given
    const h = await harness();
    await plantHolder(h.file);
    const swapper = new ScriptedSwapper([committed()]);
    const params = h.params(swapper);
    // When
    const result = swapped(
      await deliverSwap({
        ...params,
        sleep: async (ms) => {
          await params.sleep(ms);
          await rm(h.file, { force: true });
        },
      }),
    );
    // Then
    expect(result.report.outcome).toBe(SwapOutcome.Committed);
    expect(swapper.calls).toHaveLength(1);
    await expect(readFile(h.file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given a holder that is still working when the wait budget ends, when waiting, then it gives up as busy without swapping", async () => {
    // Given
    const h = await harness();
    await plantHolder(h.file);
    const swapper = new ScriptedSwapper([committed()]);
    // When
    const result = await deliverSwap(h.params(swapper, URGENT, { runLockWaitSeconds: 1 }));
    // Then
    expect(result).toEqual({ kind: "busy", waitedMs: 1000 });
    expect(swapper.calls).toHaveLength(0);
    expect(h.sleeps).toEqual([250, 250, 250, 250]);
    expect(h.waits.map((record) => record.code)).toEqual([
      DeliveryCode.RunLockWait,
      DeliveryCode.RunLockBusy,
    ]);
  });

  it("given no wait budget, when the lock is held, then it gives up at once", async () => {
    // Given
    const h = await harness();
    await plantHolder(h.file);
    // When
    const result = await deliverSwap(
      h.params(new ScriptedSwapper([committed()]), URGENT, { runLockWaitSeconds: 0 }),
    );
    // Then
    expect(result).toEqual({ kind: "busy", waitedMs: 0 });
    expect(h.sleeps).toEqual([]);
  });

  it("given the holder's process dead, when delivering, then the stale lock is taken over and the swap delivered", async () => {
    // Given
    const h = await harness();
    await plantHolder(h.file, 4_000_000);
    const swapper = new ScriptedSwapper([committed()]);
    // When
    const result = await deliverSwap(h.params(swapper));
    // Then
    expect(result.kind).toBe("swapped");
    expect(swapper.calls).toHaveLength(1);
  });

  it("given the active account already changed when the lock is won, when delivering, then it does not swap and says so", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([committed()]);
    swapper.active = "b";
    // When
    const result = await deliverSwap(h.params(swapper));
    // Then
    expect(result.kind).toBe("superseded");
    expect(swapper.calls).toHaveLength(0);
    expect(h.waits.map((record) => record.code)).toEqual([DeliveryCode.RunLockSuperseded]);
  });

  it("given a swap that throws, when delivering, then the run lock is released anyway", async () => {
    // Given
    const h = await harness();
    const swapper = new ScriptedSwapper([committed()], () => {
      throw new Error("boom");
    });
    // When
    await expect(deliverSwap(h.params(swapper))).rejects.toThrow("boom");
    // Then
    await expect(readFile(h.file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given a decision without destination, when delivering, then it is refused as a programming error", async () => {
    // Given
    const h = await harness();
    // When / Then
    await expect(
      deliverSwap(
        h.params(new ScriptedSwapper([]), { from: "a", to: null, reason: UnattendedReason.ExitBlocked }),
      ),
    ).rejects.toThrow("destination");
  });

  it("given 30 real parallel runs that all decided to swap, when they deliver, then exactly one attempts the swap and the other 29 end without attempting", async () => {
    // Given 30 deliveries sharing one lock file and one slot, with a swap that takes a moment
    const h = await harness();
    const swapper = new ScriptedSwapper(
      [committed()],
      () => new Promise((resolve) => setTimeout(resolve, 40)),
    );
    const realSleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5)));
    const waitCodes: string[] = [];
    const attemptCodes: string[] = [];
    const run = (): Promise<DeliveryResult> =>
      deliverSwap({
        ...h.params(swapper),
        sleep: realSleep,
        pollMs: 5,
        onAttempt: async (record) => void attemptCodes.push(record.code),
        onWait: async (record) => void waitCodes.push(record.code),
      });
    // When
    const results = await Promise.all(Array.from({ length: 30 }, run));
    // Then
    expect(swapper.calls).toHaveLength(1);
    expect(attemptCodes).toEqual([DeliveryCode.Committed]);
    expect(results.filter((result) => result.kind === "swapped")).toHaveLength(1);
    expect(results.filter((result) => result.kind === "superseded")).toHaveLength(29);
    expect(waitCodes.filter((code) => code === DeliveryCode.RunLockSuperseded)).toHaveLength(29);
    expect(waitCodes.filter((code) => code === DeliveryCode.RunLockBusy)).toHaveLength(0);
  });

  it("given 30 real parallel runs and a holder that fails without swapping, when they deliver, then they take turns but never attempt at the same time", async () => {
    // Given a swap that fails (refused for another reason) and takes a moment; the active account never changes
    const h = await harness();
    let running = 0;
    let overlap = 0;
    const swapper = new ScriptedSwapper([report(SwapOutcome.Refused)], async () => {
      running += 1;
      overlap = Math.max(overlap, running);
      await new Promise((resolve) => setTimeout(resolve, 3));
      running -= 1;
    });
    const realSleep = (ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, Math.min(ms, 2)));
    // When
    const results = await Promise.all(
      Array.from({ length: 30 }, () =>
        deliverSwap({
          ...h.params(swapper, URGENT, { runLockWaitSeconds: 60 }),
          sleep: realSleep,
          pollMs: 2,
        }),
      ),
    );
    // Then
    expect(overlap).toBe(1);
    expect(swapper.calls.length).toBe(results.filter((result) => result.kind === "swapped").length);
  });
});
