import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RateLimitSource } from "../src/meter/rate-limit-source.js";
import { StatuslineSource } from "../src/meter/statusline-source.js";
import { UsageCommandSource } from "../src/meter/usage-command-source.js";
import { type ProcessRequest, type ProcessRunner, UsageSourceError } from "../src/meter/usage-source.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const EPOCH_NOW = Math.floor(NOW.getTime() / 1000);

class FakeRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  constructor(private readonly output: string | Error) {}
  async run(request: ProcessRequest): Promise<string> {
    this.requests.push(request);
    if (this.output instanceof Error) throw this.output;
    return this.output;
  }
}

describe("meter: usage sources", () => {
  let box: Sandbox;
  let clock: FakeClock;
  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  describe("UsageCommandSource", () => {
    const output = "Current session: 55% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";

    it("given an account with a folder, when measuring, then it runs claude -p /usage with the account CLAUDE_CONFIG_DIR and returns the sample", async () => {
      // Given
      const runner = new FakeRunner(output);
      const source = new UsageCommandSource({
        runner,
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When
      const sample = await source.read(makeAccount({ id: "b", configDir: "/fake/folder-b" }));

      // Then
      expect(runner.requests).toHaveLength(1);
      expect(runner.requests[0]?.command).toBe("/usr/bin/env");
      expect(runner.requests[0]?.args).toEqual([
        "CLAUDE_CONFIG_DIR=/fake/folder-b",
        "claude",
        "-p",
        "/usage",
      ]);
      expect(runner.requests[0]?.cwd).toBe(join(box.folder("probe"), "b"));
      expect(sample).toMatchObject({ accountId: "b", source: "usage-command", fiveHourPercent: 55 });
    });

    it("given an account in the default slot, when measuring, then it does not set CLAUDE_CONFIG_DIR", async () => {
      // Given
      const runner = new FakeRunner(output);
      const source = new UsageCommandSource({
        runner,
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When
      await source.read(makeAccount({ id: "default", configDir: null }));

      // Then
      expect(runner.requests[0]?.args).toEqual(["claude", "-p", "/usage"]);
    });

    it("given output in an unknown format, when measuring, then it fails with a safe UsageSourceError", async () => {
      // Given
      const source = new UsageCommandSource({
        runner: new FakeRunner("nothing known"),
        clock,
        claudeCommand: "claude",
        probeDir: box.folder("probe"),
      });

      // When / Then
      await expect(source.read(makeAccount({ id: "a" }))).rejects.toBeInstanceOf(UsageSourceError);
    });
  });

  describe("RateLimitSource", () => {
    const fileFor = (id: string) => join(box.folder("input"), `${id}.txt`);

    it("given a capture of anthropic-ratelimit-unified-* headers, when reading, then it converts the fraction to a percentage and the epoch to ISO", async () => {
      // Given
      await mkdir(box.folder("input"), { recursive: true });
      await writeFile(
        fileFor("a"),
        [
          "HTTP/2 200",
          "anthropic-ratelimit-unified-status: allowed",
          "anthropic-ratelimit-unified-5h-utilization: 0.42",
          `anthropic-ratelimit-unified-5h-reset: ${EPOCH_NOW + 3600}`,
          "anthropic-ratelimit-unified-7d-utilization: 0.305",
          `anthropic-ratelimit-unified-7d-reset: ${EPOCH_NOW + 86400}`,
        ].join("\n"),
      );
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When
      const sample = await source.read(makeAccount({ id: "a" }));

      // Then
      expect(sample).toEqual({
        accountId: "a",
        measuredAt: NOW.toISOString(),
        source: "rate-limit-header",
        fiveHourPercent: 42,
        fiveHourResetsAt: "2026-12-07T16:00:00.000Z",
        weeklyPercent: 30.5,
        weeklyResetsAt: "2026-12-08T15:00:00.000Z",
        blocked: false,
      });
    });

    it("given a rejected rate_limit_event, when reading, then the account is reported blocked until resetsAt", async () => {
      // Given
      await mkdir(box.folder("input"), { recursive: true });
      const event = {
        type: "rate_limit_event",
        rate_limit_info: {
          status: "rejected",
          resetsAt: EPOCH_NOW + 7200,
          rateLimitType: "five_hour",
          utilization: 1,
        },
      };
      await writeFile(fileFor("a"), `${JSON.stringify(event)}\n`);
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When
      const sample = await source.read(makeAccount({ id: "a" }));

      // Then
      expect(sample).toMatchObject({
        blocked: true,
        fiveHourPercent: 100,
        fiveHourResetsAt: "2026-12-07T17:00:00.000Z",
      });
    });

    it("given a missing file or one with nothing recognized, when reading, then it returns null (not an error)", async () => {
      // Given
      await mkdir(box.folder("input"), { recursive: true });
      await writeFile(fileFor("empty"), 'any line\n{"type":"other"}\n');
      const source = new RateLimitSource({ clock, fileFor: (account) => fileFor(account.id) });

      // When / Then
      expect(await source.read(makeAccount({ id: "does-not-exist" }))).toBeNull();
      expect(await source.read(makeAccount({ id: "empty" }))).toBeNull();
    });
  });

  describe("StatuslineSource", () => {
    async function writeCache(name: string, ts: number, fivePercent: number): Promise<void> {
      const dir = join(box.userHome, ".claude", "limit-guard");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, name),
        JSON.stringify({
          ts,
          rate_limits: {
            five_hour: { used_percentage: fivePercent, resets_at: EPOCH_NOW + 1800 },
            seven_day: { used_percentage: 20, resets_at: EPOCH_NOW + 86400 },
          },
        }),
      );
      await utimes(join(dir, name), new Date(), new Date());
    }
    const limitGuardDir = () => join(box.userHome, ".claude", "limit-guard");

    it("given a fresh statusline cache, when reading the default-slot account, then it returns the sample of the most recent one", async () => {
      // Given
      await writeCache("old-session.json", EPOCH_NOW - 120, 10);
      await writeCache("new-session.json", EPOCH_NOW - 30, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When
      const sample = await source.read(makeAccount({ id: "default", configDir: null }));

      // Then
      expect(sample).toMatchObject({
        source: "statusline",
        fiveHourPercent: 64,
        weeklyPercent: 20,
        fiveHourResetsAt: "2026-12-07T15:30:00.000Z",
        blocked: false,
      });
    });

    it("given a stale cache (over 10 min), when reading, then it ignores it", async () => {
      // Given
      await writeCache("session.json", EPOCH_NOW - 3600, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "default", configDir: null }))).toBeNull();
    });

    it("given an account with its own folder, when reading, then it does not attribute the statusline data to it", async () => {
      // Given
      await writeCache("session.json", EPOCH_NOW - 30, 64);
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "b", configDir: "/fake/b" }))).toBeNull();
    });

    it("given a missing limit-guard folder, when reading, then it returns null", async () => {
      // Given
      const source = new StatuslineSource({ limitGuardDir: limitGuardDir(), clock });

      // When / Then
      expect(await source.read(makeAccount({ id: "default", configDir: null }))).toBeNull();
    });
  });
});
