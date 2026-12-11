import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UsageSample } from "../src/core/types.js";
import { RateLimitSource } from "../src/meter/rate-limit-source.js";
import { StatuslineSource } from "../src/meter/statusline-source.js";
import {
  formatInstant,
  isValidTimeZone,
  wallClockOf,
  wallClockToDate,
  zoneLabel,
} from "../src/meter/time.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import {
  blockState,
  effectivePercent,
  hasUsageData,
  headroomPercent,
  nextReset,
} from "../src/meter/usage-math.js";
import { parseResetText, parseUsageOutput, usageLinesToSample } from "../src/meter/usage-parser.js";
import { UsageSourceError } from "../src/meter/usage-source.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const EPOCH_NOW = Math.floor(NOW.getTime() / 1000);

function sample(overrides: Partial<UsageSample> = {}): UsageSample {
  return {
    accountId: "a",
    measuredAt: NOW.toISOString(),
    source: "fixture",
    fiveHourPercent: null,
    fiveHourResetsAt: null,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
    ...overrides,
  };
}

const IN_ONE_HOUR = new Date(NOW.getTime() + 3_600_000).toISOString();
const IN_TWO_HOURS = new Date(NOW.getTime() + 7_200_000).toISOString();
const ONE_HOUR_AGO = new Date(NOW.getTime() - 3_600_000).toISOString();

describe("meter: usage math", () => {
  it("given samples, when asking if they carry data, then a percentage or a block counts", () => {
    expect(hasUsageData(sample())).toBe(false);
    expect(hasUsageData(sample({ blocked: true }))).toBe(true);
    expect(hasUsageData(sample({ weeklyPercent: 0 }))).toBe(true);
    expect(hasUsageData(sample({ fiveHourPercent: 1 }))).toBe(true);
  });

  it("given a window whose reset passed, when computing its percent, then it is zero; null stays null", () => {
    expect(effectivePercent(null, IN_ONE_HOUR, NOW)).toBeNull();
    expect(effectivePercent(80, ONE_HOUR_AGO, NOW)).toBe(0);
    expect(effectivePercent(80, IN_ONE_HOUR, NOW)).toBe(80);
    expect(effectivePercent(80, null, NOW)).toBe(80);
  });

  describe("blockState", () => {
    it("given a full window with a future reset, when evaluating, then it is blocked until the latest full reset", () => {
      const state = blockState(
        sample({
          fiveHourPercent: 100,
          fiveHourResetsAt: IN_ONE_HOUR,
          weeklyPercent: 100,
          weeklyResetsAt: IN_TWO_HOURS,
        }),
        NOW,
      );
      expect(state).toEqual({ blocked: true, until: new Date(IN_TWO_HOURS) });
    });

    it("given a full window with no reset known, when evaluating, then it is blocked with no return time", () => {
      expect(blockState(sample({ fiveHourPercent: 100 }), NOW)).toEqual({ blocked: true, until: null });
    });

    it("given a full window whose reset already passed, when evaluating, then the account is back", () => {
      expect(blockState(sample({ fiveHourPercent: 100, fiveHourResetsAt: ONE_HOUR_AGO }), NOW)).toEqual({
        blocked: false,
        until: null,
      });
    });

    it("given the blocked flag with future resets, when evaluating, then it waits for the nearest one", () => {
      const state = blockState(
        sample({ blocked: true, fiveHourResetsAt: IN_TWO_HOURS, weeklyResetsAt: IN_ONE_HOUR }),
        NOW,
      );
      expect(state).toEqual({ blocked: true, until: new Date(IN_ONE_HOUR) });
    });

    it("given the blocked flag with only past resets, when evaluating, then it is no longer blocked", () => {
      expect(blockState(sample({ blocked: true, fiveHourResetsAt: ONE_HOUR_AGO }), NOW)).toEqual({
        blocked: false,
        until: null,
      });
    });

    it("given the blocked flag with no reset at all, when evaluating, then it is blocked with no return time", () => {
      expect(blockState(sample({ blocked: true }), NOW)).toEqual({ blocked: true, until: null });
    });

    it("given a healthy sample, when evaluating, then it is not blocked", () => {
      expect(blockState(sample({ fiveHourPercent: 10 }), NOW)).toEqual({ blocked: false, until: null });
    });
  });

  it("given windows, when computing headroom and next reset, then the tightest window rules and only future resets count", () => {
    expect(headroomPercent(sample(), NOW)).toBeNull();
    expect(headroomPercent(sample({ fiveHourPercent: 30, weeklyPercent: 70 }), NOW)).toBe(30);
    expect(headroomPercent(sample({ fiveHourPercent: 120, weeklyPercent: 0 }), NOW)).toBe(0);
    expect(
      headroomPercent(sample({ fiveHourPercent: 90, fiveHourResetsAt: ONE_HOUR_AGO, weeklyPercent: 0 }), NOW),
    ).toBe(100);
    // A week that was not measured never reads as free headroom.
    expect(headroomPercent(sample({ fiveHourPercent: 10 }), NOW)).toBeNull();
    expect(headroomPercent(sample({ weeklyPercent: 10 }), NOW)).toBeNull();
    expect(nextReset(sample(), NOW)).toBeNull();
    expect(nextReset(sample({ fiveHourResetsAt: IN_TWO_HOURS, weeklyResetsAt: IN_ONE_HOUR }), NOW)).toEqual(
      new Date(IN_ONE_HOUR),
    );
    expect(nextReset(sample({ fiveHourResetsAt: ONE_HOUR_AGO }), NOW)).toBeNull();
  });
});

describe("meter: time helpers", () => {
  it("given time zone names, when validating, then known zones pass and nonsense fails", () => {
    expect(isValidTimeZone("America/New_York")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
  });

  it("given an instant, when reading its wall clock in two zones, then the zones differ by their offset", () => {
    expect(wallClockOf(NOW, "UTC")).toEqual({ year: 2026, month: 12, day: 7, hour: 15, minute: 0 });
    expect(wallClockOf(NOW, "Asia/Tokyo")).toEqual({ year: 2026, month: 12, day: 8, hour: 0, minute: 0 });
  });

  it("given a wall clock in a zone with daylight saving, when converting, then summer and winter offsets are honored", () => {
    expect(
      wallClockToDate({ year: 2026, month: 7, day: 1, hour: 9, minute: 0 }, "America/New_York").toISOString(),
    ).toBe("2026-07-01T13:00:00.000Z");
    expect(
      wallClockToDate(
        { year: 2026, month: 12, day: 1, hour: 9, minute: 0 },
        "America/New_York",
      ).toISOString(),
    ).toBe("2026-12-01T14:00:00.000Z");
  });

  it("given an instant as Date or string, when formatting, then it prints year-month-day hour:minute and the zone label (UTC default)", () => {
    expect(formatInstant(NOW)).toBe("2026-12-07 15:00 UTC");
    expect(formatInstant(NOW.toISOString(), "Asia/Tokyo")).toBe("2026-12-08 00:00 GMT+9");
    expect(formatInstant(NOW, "America/Sao_Paulo")).toBe("2026-12-07 12:00 GMT-3");
  });

  it("given a zone, when asking for its label, then it is the short offset name for that instant", () => {
    expect(zoneLabel(NOW, "UTC")).toBe("UTC");
    expect(zoneLabel(NOW, "Europe/London")).toBe("GMT");
  });
});

describe("meter: usage output parser", () => {
  it("given session, week and per-model lines, when parsing, then kinds, percentages (capped at 100), reset text and zone are extracted", () => {
    // Given
    const output = [
      "Current session: 55% used · resets Dec 7 at 6:00pm (America/New_York)",
      "Current week (all models): 140% used - resets Dec 10",
      "Current week (Opus): 10% used",
      "Current week: 5% used • resets 9am",
      "garbage line",
    ].join("\n");

    // When
    const lines = parseUsageOutput(output);

    // Then
    expect(lines.map((line) => line.kind)).toEqual(["session", "week", "week_model", "week"]);
    expect(lines[0]).toMatchObject({
      usedPercent: 55,
      resetText: "Dec 7 at 6:00pm",
      timeZone: "America/New_York",
    });
    expect(lines[1]).toMatchObject({ usedPercent: 100, resetText: "Dec 10", timeZone: null });
    expect(lines[2]).toMatchObject({ label: "Opus", resetText: null });
  });

  it("given reset texts, when resolving, then month-day, time-only, no-time and unknown formats behave", () => {
    // Given
    const now = NOW; // 2026-12-07 15:00 UTC
    // When / Then
    expect(parseResetText("Dec 7 at 6:00pm", now, "UTC")?.toISOString()).toBe("2026-12-07T18:00:00.000Z");
    expect(parseResetText("Dec 7 at 12:30am", now, "UTC")?.toISOString()).toBe("2026-12-07T00:30:00.000Z");
    expect(parseResetText("Dec 9", now, "UTC")?.toISOString()).toBe("2026-12-09T23:59:00.000Z");
    expect(parseResetText("Jan 2 at 9am", now, "UTC")?.toISOString()).toBe("2027-01-02T09:00:00.000Z");
    expect(parseResetText("Zzz 2 at 9am", now, "UTC")).toBeNull();
    expect(parseResetText("6pm", now, "UTC")?.toISOString()).toBe("2026-12-07T18:00:00.000Z");
    expect(parseResetText("9:15am", now, "UTC")?.toISOString()).toBe("2026-12-08T09:15:00.000Z");
    expect(parseResetText("someday", now, "UTC")).toBeNull();
  });

  it("given parsed lines, when converting to a sample, then blocked follows a full window, bad zones fall back and empty input is null", () => {
    // Given
    const lines = parseUsageOutput(
      [
        "Current session: 100% used · resets 6pm (Not/AZone)",
        "Current week: 20% used · resets Dec 9 at 9am",
      ].join("\n"),
    );

    // When
    const result = usageLinesToSample(lines, {
      accountId: "a",
      now: NOW,
      source: "usage-command",
      defaultTimeZone: "UTC",
    });

    // Then
    expect(result).toMatchObject({
      fiveHourPercent: 100,
      fiveHourResetsAt: "2026-12-07T18:00:00.000Z",
      weeklyPercent: 20,
      weeklyResetsAt: "2026-12-09T09:00:00.000Z",
      blocked: true,
    });
    expect(usageLinesToSample([], { accountId: "a", now: NOW, source: "usage-command" })).toBeNull();
    expect(
      usageLinesToSample(parseUsageOutput("Current week (Opus): 3% used"), {
        accountId: "a",
        now: NOW,
        source: "usage-command",
      }),
    ).toBeNull();
  });
});

describe("meter: rate-limit capture and statusline cache (edge cases)", () => {
  let box: Sandbox;
  let clock: FakeClock;
  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
    await mkdir(box.folder("input"), { recursive: true });
  });
  afterEach(async () => {
    await box.cleanup();
  });
  const file = () => join(box.folder("input"), "a.txt");
  const rateLimit = () => new RateLimitSource({ clock, fileFor: () => file() });

  it("given an account with no capture configured or a missing file, when reading, then it returns null", async () => {
    expect(
      await new RateLimitSource({ clock, fileFor: () => null }).read(makeAccount({ id: "a" })),
    ).toBeNull();
    expect(await rateLimit().read(makeAccount({ id: "a" }))).toBeNull();
  });

  it("given a capture that is not a file, when reading, then it fails with a safe error", async () => {
    // Given
    await mkdir(file());

    // When / Then
    await expect(rateLimit().read(makeAccount({ id: "a" }))).rejects.toThrow(
      new UsageSourceError("could not read the header capture"),
    );
  });

  it("given a capture with no recognizable line, when reading, then it returns null", async () => {
    await writeFile(
      file(),
      ["HTTP/2 200", "content-type: text/plain", '{"type":"other"}', "{broken", ""].join("\n"),
    );
    expect(await rateLimit().read(makeAccount({ id: "a" }))).toBeNull();
  });

  it("given events for both windows with ms epochs, ISO dates and a later allowed status, when reading, then the last values win and the block clears", async () => {
    // Given
    await writeFile(
      file(),
      [
        JSON.stringify({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "rejected",
            rateLimitType: "five_hour",
            utilization: 1,
            resetsAt: (EPOCH_NOW + 60) * 1000,
          },
        }),
        JSON.stringify({
          type: "rate_limit_event",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "seven_day",
            utilization: 0.5,
            resetsAt: "2026-12-09T00:00:00Z",
          },
        }),
        JSON.stringify({
          type: "rate_limit_event",
          status: "allowed_warning",
          rateLimitType: "other",
          resetsAt: "not a date",
        }),
      ].join("\n"),
    );

    // When
    const result = await rateLimit().read(makeAccount({ id: "a" }));

    // Then
    expect(result).toMatchObject({
      fiveHourPercent: 100,
      fiveHourResetsAt: new Date((EPOCH_NOW + 60) * 1000).toISOString(),
      weeklyPercent: 50,
      weeklyResetsAt: "2026-12-09T00:00:00.000Z",
      blocked: false,
    });
  });

  it("given a rejected status header, text epochs and junk values, when reading, then it is blocked and junk becomes null", async () => {
    // Given
    await writeFile(
      file(),
      [
        "Anthropic-RateLimit-Unified-Status: REJECTED",
        "anthropic-ratelimit-unified-5h-utilization: abc",
        `anthropic-ratelimit-unified-5h-reset: ${EPOCH_NOW + 10}`,
        "anthropic-ratelimit-unified-7d-utilization: 3",
        "anthropic-ratelimit-unified-7d-reset: 2026-12-10T00:00:00Z",
        "anthropic-ratelimit-unified-other: 1",
        "no colon here",
      ].join("\r\n"),
    );

    // When
    const result = await rateLimit().read(makeAccount({ id: "a" }));

    // Then
    expect(result).toMatchObject({
      fiveHourPercent: null,
      weeklyPercent: 100,
      weeklyResetsAt: "2026-12-10T00:00:00.000Z",
      blocked: true,
    });
  });

  describe("StatuslineSource", () => {
    const dir = () => join(box.userHome, ".claude", "limit-guard");
    const source = () => new StatuslineSource({ limitGuardDir: dir(), clock });

    it("given no cache folder, when reading the default account, then it returns null", async () => {
      expect(await source().read(makeAccount({ id: "d", configDir: null }))).toBeNull();
    });

    it("given a cache folder that cannot be listed, when reading, then it fails with a safe error", async () => {
      // Given
      await mkdir(join(box.userHome, ".claude"), { recursive: true });
      await writeFile(dir(), "I am a file, not a folder");

      // When / Then
      await expect(source().read(makeAccount({ id: "d", configDir: null }))).rejects.toThrow(
        "could not list the statusline cache",
      );
    });

    it("given broken, schema-violating and window-less caches, when reading, then they are skipped", async () => {
      // Given
      await mkdir(dir(), { recursive: true });
      await writeFile(join(dir(), "broken.json"), "{nope");
      await writeFile(join(dir(), "shape.json"), JSON.stringify({ ts: "x" }));
      await writeFile(join(dir(), "nowindows.json"), JSON.stringify({ ts: EPOCH_NOW - 5, rate_limits: {} }));
      await writeFile(join(dir(), "ignored.txt"), "x");

      // When / Then
      expect(await source().read(makeAccount({ id: "d", configDir: null }))).toBeNull();
    });

    it("given only a weekly window at 100%, when reading, then the account is blocked and the five-hour side is null", async () => {
      // Given
      await mkdir(dir(), { recursive: true });
      await writeFile(
        join(dir(), "s.json"),
        JSON.stringify({ ts: EPOCH_NOW - 5, rate_limits: { seven_day: { used_percentage: 100 } } }),
      );

      // When
      const result = await source().read(makeAccount({ id: "d", configDir: null }));

      // Then
      expect(result).toMatchObject({
        fiveHourPercent: null,
        weeklyPercent: 100,
        weeklyResetsAt: null,
        blocked: true,
      });
    });
  });
});

describe("meter: usage cache", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
    await mkdir(box.home, { recursive: true });
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("given stored samples, when reading within and after the TTL, then only fresh ones are returned", async () => {
    // Given
    const clock = new FakeClock(NOW);
    const cache = new UsageCache(join(box.home, "cache.json"), clock, 60_000);
    await cache.store([sample({ accountId: "a", fiveHourPercent: 10 })]);

    // When
    const within = await cache.fresh();
    clock.advance(120_000);
    const after = await cache.fresh();

    // Then
    expect(within.get("a")?.fiveHourPercent).toBe(10);
    expect(after.size).toBe(0);
  });

  it("given nothing to store, when storing, then no file is created", async () => {
    // Given
    const file = join(box.home, "cache.json");

    // When
    await new UsageCache(file, new FakeClock(NOW)).store([]);

    // Then
    expect((await new UsageCache(file, new FakeClock(NOW)).fresh()).size).toBe(0);
  });

  it("given a corrupted or wrongly-shaped cache file, when reading, then it behaves as an empty cache and the next store repairs it", async () => {
    // Given
    const file = join(box.home, "cache.json");
    const cache = new UsageCache(file, new FakeClock(NOW));
    await writeFile(file, "{broken");
    const broken = await cache.fresh();
    await writeFile(file, JSON.stringify({ version: 2 }));
    const wrongShape = await cache.fresh();

    // When
    await cache.store([sample({ accountId: "b", weeklyPercent: 5 })]);

    // Then
    expect(broken.size).toBe(0);
    expect(wrongShape.size).toBe(0);
    expect((await cache.fresh()).get("b")?.weeklyPercent).toBe(5);
  });

  it("given an unreadable cache file (permissions), when reading, then it is treated as empty", async () => {
    // Given
    const file = join(box.home, "cache.json");
    await writeFile(file, "{}");
    await chmod(file, 0o000);

    // When
    const result = await new UsageCache(file, new FakeClock(NOW)).fresh();

    // Then
    expect(result.size).toBe(0);
    await chmod(file, 0o600);
  });
});
