import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccountRecord, UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { UsageMeter } from "../src/meter/usage-meter.js";
import type { UsageSource } from "../src/meter/usage-source.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

function sampleOf(account: AccountRecord, percent: number): UsageSample {
  return {
    accountId: account.id,
    measuredAt: NOW.toISOString(),
    source: "usage-command",
    fiveHourPercent: percent,
    fiveHourResetsAt: "2026-12-07T18:00:00.000Z",
    weeklyPercent: 10,
    weeklyResetsAt: "2026-12-12T18:00:00.000Z",
    blocked: false,
  };
}

describe("meter: cache and folder identity", () => {
  let box: Sandbox;
  let clock: FakeClock;
  let cache: UsageCache;
  let percent: number;
  let calls: number;
  let meter: UsageMeter;
  const account = makeAccount({ id: "p" });

  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
    cache = new UsageCache(`${box.home}/usage-cache.json`, clock);
    percent = 72;
    calls = 0;
    const source: UsageSource = {
      kind: "usage-command",
      spawnsProcess: true,
      read: async (target) => {
        calls += 1;
        return sampleOf(target, percent);
      },
    };
    meter = new UsageMeter({ sources: [source], cache, clock });
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given a sample cached under one identity, when the folder is logged in as another, then it measures again", async () => {
    // Given
    await meter.measure([account], { live: true, identity: new Map([["p", "aaaaaa"]]) });
    percent = 0;

    // When
    const [reading] = await meter.measure([account], { live: true, identity: new Map([["p", "bbbbbb"]]) });

    // Then
    expect(calls).toBe(2);
    expect(reading?.sample.fiveHourPercent).toBe(0);
  });

  it("given a sample cached under the same identity, when measuring, then the cache is reused", async () => {
    // Given
    await meter.measure([account], { live: true, identity: new Map([["p", "aaaaaa"]]) });
    percent = 0;

    // When
    const [reading] = await meter.measure([account], { live: true, identity: new Map([["p", "aaaaaa"]]) });

    // Then
    expect(calls).toBe(1);
    expect(reading?.sample.fiveHourPercent).toBe(72);
  });

  it("given a cache written before identities were recorded, when measuring with an identity, then the entry still counts", async () => {
    // Given
    await meter.measure([account], { live: true });

    // When
    await meter.measure([account], { live: true, identity: new Map([["p", "aaaaaa"]]) });

    // Then
    expect(calls).toBe(1);
  });

  it("given a fresh cache, when measuring with fresh, then the source is asked again", async () => {
    // Given
    await meter.measure([account], { live: true });

    // When
    await meter.measure([account], { live: true, fresh: true });

    // Then
    expect(calls).toBe(2);
  });
});
