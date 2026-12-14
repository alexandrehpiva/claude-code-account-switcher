import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlockObservation, ClaudeCapacityJudge } from "../src/router/claude-capacity.js";
import { PlanWindow } from "../src/router/plan-limit.js";
import { account, seedRegistry, seedSwapState } from "./integration-support.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";
import { FakeProcesses, sample, seedUsageCache } from "./router-support.js";

const RESET_FUTURE = "2026-12-07T19:00:00.000Z";
const RESET_PAST = "2026-12-07T14:00:00.000Z";
const BEFORE = new Date("2026-12-07T14:59:00.000Z");

let box: Sandbox;
let clock: FakeClock;
let processes: FakeProcesses;
let judge: ClaudeCapacityJudge;

beforeEach(async () => {
  box = await makeSandbox();
  clock = new FakeClock(NOW);
  processes = new FakeProcesses();
  judge = new ClaudeCapacityJudge({ paths: box.paths, clock, commands: processes });
});
afterEach(async () => {
  await box.cleanup();
});

function observed(accountId: string, resetsAt: string | null = RESET_FUTURE): BlockObservation {
  return {
    accountId,
    observedAt: NOW,
    signal: { window: PlanWindow.FiveHour, resetsAt: resetsAt === null ? null : new Date(resetsAt) },
  };
}

async function vault(
  active: string,
  others: readonly string[],
  classes: Record<string, "work" | "personal"> = {},
) {
  const ids = [active, ...others];
  await seedRegistry(
    box,
    ids.map((id) => account(id, { class: classes[id] ?? "work" })),
  );
  await seedSwapState(
    box,
    active,
    Object.fromEntries(ids.map((id) => [id, { state: id === active ? "active" : "parked" } as const])),
  );
}

describe("router: is there a Claude account with headroom? (the auto-swap rule, read-only)", () => {
  it("given A active and blocked by the 429 and B in the vault at 40% used, when assessed, then there is headroom and the 429 is just passed through", async () => {
    // Given
    await vault("work-a", ["work-b"]);
    await seedUsageCache(box, [sample("work-b", 40, RESET_FUTURE, BEFORE)], BEFORE);
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict).toMatchObject({ decided: true, activeBlocked: true, noSlack: false });
  });

  it("given A blocked by the 429 and B also blocked in the measurement, when assessed, then neither has headroom and the comeback time is reported", async () => {
    // Given
    await vault("work-a", ["work-b"]);
    await seedUsageCache(box, [sample("work-b", 100, RESET_FUTURE, BEFORE, true)], BEFORE);
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict).toMatchObject({ decided: true, activeBlocked: true, noSlack: true });
    expect(verdict.comebackAt?.toISOString()).toBe(RESET_FUTURE);
  });

  it("given a single account in the vault and its 429, when assessed, then no other account has headroom", async () => {
    // Given
    await vault("work-a", []);
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict).toMatchObject({ decided: true, activeBlocked: true, noSlack: true });
  });

  it("given B usable only in a folder the policy forbids (session open in work/ and B personal), when assessed, then B does not count as headroom", async () => {
    // Given
    await vault("work-a", ["personal"], { personal: "personal" });
    await seedUsageCache(box, [sample("personal", 10, RESET_FUTURE, BEFORE)], BEFORE);
    processes.folder = "/home/user/work/app";
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict.noSlack).toBe(true);
  });

  it("given a vault without an active account, when assessed, then it does not decide (the router passes through)", async () => {
    // Given
    await seedRegistry(box, [account("work-a")]);
    await seedSwapState(box, null, {});
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict.decided).toBe(false);
    expect(await judge.activeAccountId()).toBeNull();
  });

  it("given an unreadable vault state, when assessed, then it does not decide instead of assuming 'no headroom'", async () => {
    // Given
    await vault("work-a", ["work-b"]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(`${box.home}/swap-state.json`, "{ broken");
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict.decided).toBe(false);
  });

  it("given that the observed window has already reset, when assessed, then the observation no longer holds and the active account is not blocked", async () => {
    // Given
    await vault("work-a", ["work-b"]);
    await seedUsageCache(box, [sample("work-a", 30, null, BEFORE)], BEFORE);
    // When
    const verdict = await judge.assess(observed("work-a", RESET_PAST));
    // Then
    expect(verdict.activeBlocked).toBe(false);
  });

  it("given that cca measured the active account AFTER the observation, when assessed, then the measurement wins (not blocked)", async () => {
    // Given
    await vault("work-a", ["work-b"]);
    const observation = { ...observed("work-a", null), observedAt: BEFORE };
    await seedUsageCache(box, [sample("work-a", 20, RESET_FUTURE, NOW)], NOW);
    // When
    const verdict = await judge.assess(observation);
    // Then
    expect(verdict.activeBlocked).toBe(false);
  });

  it("given that the active account changed since the observation, when assessed, then the observation of the old account is ignored", async () => {
    // Given
    await vault("work-b", ["work-a"]);
    await seedUsageCache(box, [sample("work-b", 10, RESET_FUTURE, BEFORE)], BEFORE);
    // When
    const verdict = await judge.assess(observed("work-a"));
    // Then
    expect(verdict).toMatchObject({ decided: true, activeBlocked: false, activeAccountId: "work-b" });
  });

  it("given an observed limit without a reset time, when assessed, then it stays blocked until a new measurement says otherwise", async () => {
    // Given
    await vault("work-a", []);
    // When
    const verdict = await judge.assess(observed("work-a", null));
    // Then
    expect(verdict).toMatchObject({ activeBlocked: true, noSlack: true, comebackAt: null });
  });
});

describe("router: CCA_AUTO_BURN_EXPIRING applies to the capacity verdict", () => {
  /** The active account is past the threshold and its week, with leftover, resets in a few hours. */
  async function expiringWeek(): Promise<void> {
    await vault("work-a", ["work-b"]);
    const expiring = {
      ...sample("work-a", 90, RESET_FUTURE, NOW),
      weeklyPercent: 50,
      weeklyResetsAt: "2026-12-07T21:00:00.000Z",
    };
    await seedUsageCache(box, [expiring, sample("work-b", 40, RESET_FUTURE, BEFORE)], NOW);
  }

  it("given an expiring week and no override, when assessed, then the account is kept to be spent", async () => {
    // Given
    await expiringWeek();
    // When
    const verdict = await judge.assess(null);
    // Then
    expect(verdict.basis.startsWith("keep/")).toBe(true);
  });

  it("given the override set to 0, when assessed, then the judge decides as with the option off", async () => {
    // Given
    await expiringWeek();
    const overridden = new ClaudeCapacityJudge({
      paths: box.paths,
      clock,
      commands: processes,
      env: { CCA_AUTO_BURN_EXPIRING: "0" },
    });
    // When
    const verdict = await overridden.assess(null);
    // Then
    expect(verdict.basis.startsWith("swap/")).toBe(true);
  });
});
