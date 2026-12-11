import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import { account, runRegistry, seedRegistry, seedSwapState, seedUsage } from "./integration-support.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

/**
 * The fields of `cca status --json` that external clients (for example an assistant that runs `claude -p`) may
 * rely on. Adding fields is fine; renaming, removing or retyping one of these must fail here.
 */
let box: Sandbox;
let clock: FakeClock;
beforeEach(async () => {
  box = await makeSandbox();
  clock = new FakeClock(NOW);
});
afterEach(async () => {
  await box.cleanup();
});

const FINISHED_AT = "2026-12-07T11:30:00.000Z";

async function reportWithBlockedActive() {
  await seedRegistry(box, [account("a"), account("b", { configDir: "/x/folder-b" })]);
  const state = await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
  await new SwapStateStore(swapStatePath(box.paths)).save({
    ...state,
    lastSwap: { journalId: "j-1", finishedAt: FINISHED_AT },
  });
  await seedUsage(box, "a", 100, 40);
  await seedUsage(box, "b", 20, 10);
  const result = await runRegistry(box, clock, ["status", "--json"]);
  expect(result.code).toBe(0);
  return JSON.parse(result.out);
}

describe("cca status --json: the contract for clients", () => {
  it("given a blocked active account and a parked one with room, when a client reads the status, then the guaranteed fields exist with these names and types", async () => {
    // Given / When
    const report = await reportWithBlockedActive();
    // Then
    expect(report.version).toBe(1);
    expect(typeof report.generatedAt).toBe("string");
    expect(Number.isNaN(Date.parse(report.generatedAt))).toBe(false);
    expect(typeof report.slot.activeAccountId).toBe("string");
    expect(Array.isArray(report.accounts)).toBe(true);
    for (const entry of report.accounts) {
      expect(typeof entry.id).toBe("string");
      expect(entry.configDir === null || typeof entry.configDir === "string").toBe(true);
      expect(["available", "blocked", "unmeasured", "no-login", "identity-mismatch"]).toContain(entry.state);
      expect(typeof entry.usage.measured).toBe("boolean");
      expect(typeof entry.usage.measuredAt).toBe("string");
      expect(typeof entry.usage.blocked).toBe("boolean");
      for (const key of ["fiveHourPercent", "weeklyPercent", "headroomPercent"]) {
        expect(entry.usage[key] === null || typeof entry.usage[key] === "number").toBe(true);
      }
      expect(entry.usage.blockedUntil === null || typeof entry.usage.blockedUntil === "string").toBe(true);
    }
  });

  it("given the same report, when a client looks for the active account and the room, then the values are the expected ones", async () => {
    // Given / When
    const report = await reportWithBlockedActive();
    // Then
    const byId = Object.fromEntries(report.accounts.map((entry: { id: string }) => [entry.id, entry]));
    expect(report.slot.activeAccountId).toBe("a");
    expect(byId.a.state).toBe("blocked");
    expect(byId.a.usage.blocked).toBe(true);
    expect(typeof byId.a.usage.blockedUntil).toBe("string");
    expect(byId.b.state).toBe("available");
    expect(byId.b.usage.blocked).toBe(false);
    expect(byId.b.usage.blockedUntil).toBeNull();
    expect(byId.b.usage.fiveHourPercent).toBe(20);
    expect(byId.b.usage.headroomPercent).toBeGreaterThan(0);
    expect(byId.b.configDir).toBe("/x/folder-b");
  });

  it("given a swap on record, when a client reads the slot, then changedAt is the ISO time it finished", async () => {
    // Given / When
    const report = await reportWithBlockedActive();
    // Then
    expect(report.slot.changedAt).toBe(FINISHED_AT);
  });

  it("given the status, when a client reads it, then no secret, token or full email is in the output", async () => {
    // Given
    await seedRegistry(box, [account("a")]);
    await seedSwapState(box, "a", { a: { state: "active" } });
    // When
    const result = await runRegistry(box, clock, ["status", "--json"]);
    // Then
    expect(result.out).not.toMatch(/accessToken|refreshToken|FICT-|sk-ant|[\w.-]+@/);
  });
});
