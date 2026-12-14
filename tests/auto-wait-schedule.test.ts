import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { CheckReason, checkIntervalAfter, RETURN_SLACK_SECONDS } from "../src/auto/check-interval.js";
import { UnattendedAction } from "../src/auto/unattended-decision.js";
import { UsageHistoryStore } from "../src/auto/usage-history.js";
import { at, DAY, decide, HOUR, MIN, NOW_MS } from "./auto-decision-support.js";
import {
  activeId,
  enableWaiting,
  FakeCommands,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

const SECOND = 1000;
const PARAMS = { checkMinSeconds: 30, checkMaxSeconds: 300 };
const SCHEDULED = [...UNATTENDED, "--scheduled"];
const FAR_WEEK = at(3 * DAY);

function waitingDecision(otherReturnsInMs: number) {
  return decide({
    active: { five: 100, fiveReset: at(HOUR), week: 40, weekReset: FAR_WEEK, blocked: true },
    other: { five: 100, fiveReset: at(otherReturnsInMs), week: 40, weekReset: FAR_WEEK, blocked: true },
  });
}

describe("waiting: the next check follows the first return", () => {
  it("given a wait whose first account returns in 3 min, when the interval is derived, then it is the return plus the slack, not 300 s", () => {
    // Given
    const decision = waitingDecision(3 * MIN);
    // When
    const interval = checkIntervalAfter(decision, PARAMS, new Date(NOW_MS));
    // Then
    expect(decision.action).toBe(UnattendedAction.Wait);
    expect(decision.comebackAt?.toISOString()).toBe(at(3 * MIN));
    expect(interval).toEqual({ seconds: 180 + RETURN_SLACK_SECONDS, reason: CheckReason.Waiting });
  });

  it("given a first return 10 s away, when the interval is derived, then it never goes below checkMinSeconds", () => {
    const interval = checkIntervalAfter(waitingDecision(10 * SECOND), PARAMS, new Date(NOW_MS));
    expect(interval.seconds).toBe(30);
  });

  it("given a first return 40 min away, when the interval is derived, then it stays at checkMaxSeconds (the monitor keeps measuring)", () => {
    const interval = checkIntervalAfter(waitingDecision(40 * MIN), PARAMS, new Date(NOW_MS));
    expect(interval.seconds).toBe(300);
  });

  it("given a wait with no known return, when the interval is derived, then it is checkMaxSeconds", () => {
    const decision = { ...waitingDecision(3 * MIN), comebackAt: null, comebackAccountId: null };
    expect(checkIntervalAfter(decision, PARAMS, new Date(NOW_MS)).seconds).toBe(300);
  });
});

async function blockedLab(returnsInSeconds: {
  a: number;
  b: number;
}): Promise<{ lab: Lab; commands: FakeCommands }> {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enableWaiting(lab, commands);
  const base = lab.clock.now().getTime();
  await seedUsage(lab, "a", 100, undefined, Math.round(base / 1000) + returnsInSeconds.a);
  await seedUsage(lab, "b", 100, undefined, Math.round(base / 1000) + returnsInSeconds.b);
  return { lab, commands };
}

describe("every account blocked: the monitor keeps going and swaps at the first check after the return", () => {
  it("given all accounts blocked and the first back in 10 min, when launchd ticks every 60 s, then the next check is never more than checkMaxSeconds away and the swap lands within 1 min of the return", async () => {
    // Given
    const { lab, commands } = await blockedLab({ a: 25 * 60, b: 10 * 60 });
    const start = lab.clock.now().getTime();
    const returnAt = start + 10 * 60 * SECOND;
    const store = new AutoStateStore(lab.paths.autoStateFile);
    const horizons: number[] = [];
    let swappedAt: number | null = null;
    // When: the active account is blocked in the files, so every tick is due; the wait is re-decided each time
    for (let tick = 0; tick <= 14 && swappedAt === null; tick += 1) {
      await runCca(lab, commands, SCHEDULED);
      const { nextCheckAt } = await store.load();
      if (nextCheckAt !== null) horizons.push((Date.parse(nextCheckAt) - lab.clock.now().getTime()) / SECOND);
      if ((await activeId(lab)) === "b") swappedAt = lab.clock.now().getTime();
      else lab.clock.advance(60 * SECOND);
    }
    // Then: the monitor never schedules itself further than checkMaxSeconds, and swaps right after the return
    expect(horizons.length).toBeGreaterThan(5);
    expect(Math.max(...horizons)).toBeLessThanOrEqual(300);
    expect(swappedAt).not.toBeNull();
    expect((swappedAt ?? 0) - returnAt).toBeGreaterThanOrEqual(0);
    expect((swappedAt ?? 0) - returnAt).toBeLessThanOrEqual(60 * SECOND);
  });

  it("given a return 4 min away, when the wait is decided, then nextCheckAt is the return plus 5 s", async () => {
    // Given
    const { lab, commands } = await blockedLab({ a: 25 * 60, b: 4 * 60 });
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.nextCheckAt).toBe(new Date(lab.clock.now().getTime() + 245 * SECOND).toISOString());
  });

  it("given a parked account that was blocked and left no fresh reading, when its reset passes, then the first tick after it takes the earlier reading as a candidate and swaps", async () => {
    // Given: `b` has no folder (the usage command cannot reach it), no header file, and only an old blocked reading in the history
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    const now = lab.clock.now();
    await seedUsage(lab, "a", 100, undefined, Math.round(now.getTime() / 1000) + 3 * 3600);
    await new UsageHistoryStore(lab.paths.usageHistoryFile).record(
      [
        {
          accountId: "b",
          measuredAt: new Date(now.getTime() - 30 * MIN).toISOString(),
          source: "fixture",
          fiveHourPercent: 100,
          fiveHourResetsAt: new Date(now.getTime() + 10 * MIN).toISOString(),
          weeklyPercent: 20,
          weeklyResetsAt: new Date(now.getTime() + 4 * DAY).toISOString(),
          blocked: true,
        },
      ],
      now,
    );
    // When: before the reset the decision waits and names the comeback of `b`
    await runCca(lab, commands, SCHEDULED);
    const waiting = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(await activeId(lab)).toBe("a");
    expect(waiting.nextCheckAt).toBe(new Date(now.getTime() + 300 * SECOND).toISOString());
    lab.clock.advance(11 * MIN);
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });
});
