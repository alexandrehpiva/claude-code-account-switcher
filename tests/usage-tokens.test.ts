import { mkdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeSandbox, PLANTED, type Sandbox } from "./registry-support.js";
import {
  appendSession,
  assistantLine,
  CONVERSATION_SECRET,
  defaultSession,
  HASH_A,
  HASH_B,
  journalSwap,
  ownerLine,
  PRIVATE_PATH,
  registerAccounts,
  reportOf,
  runUsage,
  userLine,
  writeSession,
} from "./usage-support.js";

let sandbox: Sandbox;
beforeEach(async () => {
  sandbox = await makeSandbox();
});
afterEach(async () => {
  await sandbox.cleanup();
});

const DAY = "2026-12-03";
const at = (time: string, day = DAY): string => `${day}T${time}.000Z`;

describe("cca usage tokens: counting", () => {
  it("given responses with all counters, when counted, then the day, model and account hold the exact sums", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({
        at: at("10:00:00"),
        messageId: "m1",
        input: 3,
        output: 7,
        cacheRead: 100,
        write5m: 5,
        write1h: 9,
        webSearch: 1,
      }),
      assistantLine({
        at: at("11:00:00"),
        messageId: "m2",
        input: 1,
        output: 2,
        cacheRead: 3,
        write5m: 4,
        write1h: 5,
      }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.version).toBe(1);
    expect(report.buckets).toEqual([
      {
        day: DAY,
        accountId: null,
        model: "claude-model-a",
        fast: false,
        inferenceGeo: "global",
        attribution: "unknown",
        responses: 2,
        inputTokens: 4,
        outputTokens: 9,
        cacheWrite5mTokens: 9,
        cacheWrite1hTokens: 14,
        cacheReadTokens: 103,
        webSearchRequests: 1,
      },
    ]);
  });

  it("given models, fast mode and regions, when counted, then each combination is its own bucket", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("10:00:00"), messageId: "m1", model: "claude-model-a" }),
      assistantLine({ at: at("10:01:00"), messageId: "m2", model: "claude-model-b" }),
      assistantLine({ at: at("10:02:00"), messageId: "m3", model: "claude-model-a", speed: "fast" }),
      assistantLine({ at: at("10:03:00"), messageId: "m4", model: "claude-model-a", geo: "us" }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets.map((b) => [b.model, b.fast, b.inferenceGeo])).toEqual([
      ["claude-model-a", false, "global"],
      ["claude-model-a", false, "us"],
      ["claude-model-a", true, "global"],
      ["claude-model-b", false, "global"],
    ]);
  });

  it("given the same response in two lines and in a resumed session file, when counted, then it counts once", async () => {
    // Given
    const line = assistantLine({ at: at("10:00:00"), requestId: "req-9", messageId: "m9", output: 50 });
    await writeSession(defaultSession(sandbox, "s1"), [line, line]);
    await writeSession(defaultSession(sandbox, "s2", "project-b"), [line]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets).toHaveLength(1);
    expect(report.buckets[0]).toMatchObject({ responses: 1, outputTokens: 50 });
    expect(report.scan.duplicateResponses).toBe(2);
  });

  it("given records outside the window, when counted, then only the window is reported but coveredSince sees all", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("10:00:00", "2026-11-20"), messageId: "old" }),
      assistantLine({ at: at("10:00:00"), messageId: "in" }),
      assistantLine({ at: at("10:00:00", "2026-12-20"), messageId: "future" }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets.map((b) => b.day)).toEqual([DAY]);
    expect(report.coveredSince).toBe("2026-11-20");
  });

  it("given a response near midnight UTC, when counted in another zone, then it falls on that zone's day", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: "2026-12-03T22:30:00.000Z", messageId: "m1" }),
      assistantLine({ at: "2026-12-03T18:10:00.000Z", messageId: "m2" }),
    ]);
    // When
    const utc = await reportOf(sandbox, ["--timezone", "UTC"]);
    const kathmandu = await reportOf(sandbox, ["--timezone", "Asia/Kathmandu"]);
    // Then (+05:45: 22:30 UTC is 04:15 the next day, 18:10 UTC is 23:55 the same day)
    expect(utc.buckets.map((b) => [b.day, b.responses])).toEqual([["2026-12-03", 2]]);
    expect(kathmandu.buckets.map((b) => [b.day, b.responses])).toEqual([
      ["2026-12-03", 1],
      ["2026-12-04", 1],
    ]);
  });

  it("given conversation text and paths in the records, when counted, then no output or file holds them", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      userLine(),
      assistantLine({ at: at("10:00:00"), messageId: "m1" }),
      ownerLine(PLANTED.uuidA),
      `not json at all ${CONVERSATION_SECRET}`,
    ]);
    // When
    const json = await runUsage(sandbox, ["--from", "2026-12-01", "--to", "2026-12-07", "--json"]);
    const human = await runUsage(sandbox, ["--from", "2026-12-01", "--to", "2026-12-07"]);
    // Then
    const everything = [
      ...json.out,
      ...json.err,
      ...human.out,
      ...human.err,
      await readFile(sandbox.paths.usageCacheFile, "utf8"),
    ].join("\n");
    for (const planted of [CONVERSATION_SECRET, PRIVATE_PATH, PLANTED.uuidA, sandbox.userHome]) {
      expect(everything).not.toContain(planted);
    }
  });
});

describe("cca usage tokens: which account", () => {
  it("given a session that recorded the account hash, when counted, then it is measured and mapped to the registered account", async () => {
    // Given
    await registerAccounts(sandbox, [
      { id: "acct-a", accountHash: HASH_A },
      { id: "acct-b", accountHash: HASH_B },
    ]);
    await writeSession(defaultSession(sandbox, "s1"), [
      ownerLine(PLANTED.uuidA),
      assistantLine({ at: at("10:00:00"), messageId: "m1", output: 10 }),
      ownerLine(PLANTED.uuidB),
      assistantLine({ at: at("10:05:00"), messageId: "m2", output: 20 }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets.map((b) => [b.accountId, b.attribution, b.outputTokens])).toEqual([
      ["acct-a", "recorded", 10],
      ["acct-b", "recorded", 20],
    ]);
    expect(report.attribution.recorded?.percent).toBe(100);
  });

  it("given a hash that no registered account has, when counted, then it is unknown, never guessed", async () => {
    // Given
    await registerAccounts(sandbox, [{ id: "acct-a", accountHash: HASH_A }]);
    await writeSession(defaultSession(sandbox, "s1"), [
      ownerLine(PLANTED.uuidB),
      assistantLine({ at: at("10:00:00"), messageId: "m1" }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets[0]).toMatchObject({ accountId: null, attribution: "unknown" });
  });

  it("given a file in an account's own folder, when counted, then the account is measured from the folder", async () => {
    // Given
    const folder = join(sandbox.root, "acct-b-folder");
    await registerAccounts(sandbox, [{ id: "acct-b", configDir: folder }]);
    await writeSession(join(folder, "projects", "p", "s.jsonl"), [
      assistantLine({ at: at("10:00:00"), messageId: "m1" }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets[0]).toMatchObject({ accountId: "acct-b", attribution: "recorded" });
  });

  it("given the swap journal, when a response has no recorded account, then it is estimated from who held the login", async () => {
    // Given
    await journalSwap(sandbox, "acct-a", at("08:00:00"));
    await journalSwap(sandbox, "acct-b", at("12:00:00"));
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("07:00:00"), messageId: "before", output: 1 }),
      assistantLine({ at: at("09:00:00"), messageId: "first", output: 2 }),
      assistantLine({ at: at("13:00:00"), messageId: "second", output: 4 }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets.map((b) => [b.accountId, b.attribution, b.outputTokens])).toEqual([
      ["acct-a", "timeline", 2],
      ["acct-b", "timeline", 4],
      [null, "unknown", 1],
    ]);
  });

  it("given a mix, when reported, then each attribution has its tokens and percentage of the window", async () => {
    // Given
    await registerAccounts(sandbox, [{ id: "acct-a", accountHash: HASH_A }]);
    await journalSwap(sandbox, "acct-b", at("08:00:00"));
    await writeSession(defaultSession(sandbox, "s1"), [
      ownerLine(PLANTED.uuidA),
      assistantLine({ at: at("09:00:00"), messageId: "m1", input: 0, output: 60 }),
    ]);
    await writeSession(defaultSession(sandbox, "s2"), [
      assistantLine({ at: at("09:00:00"), messageId: "m2", sessionId: "session-2", input: 0, output: 30 }),
      assistantLine({ at: at("07:00:00"), messageId: "m3", sessionId: "session-2", input: 0, output: 10 }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.attribution).toEqual({
      recorded: { responses: 1, tokens: 60, percent: 60 },
      timeline: { responses: 1, tokens: 30, percent: 30 },
      unknown: { responses: 1, tokens: 10, percent: 10 },
    });
  });

  it("given a subagent file, when counted, then it takes the account its session recorded", async () => {
    // Given
    await registerAccounts(sandbox, [{ id: "acct-a", accountHash: HASH_A }]);
    await writeSession(defaultSession(sandbox, "main"), [
      ownerLine(PLANTED.uuidA, "session-7"),
      assistantLine({ at: at("10:00:00"), messageId: "m1", sessionId: "session-7" }),
    ]);
    await writeSession(
      join(sandbox.userHome, ".claude", "projects", "project-a", "main", "subagents", "agent-1.jsonl"),
      [assistantLine({ at: at("10:01:00"), messageId: "m2", sessionId: "session-7" })],
    );
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets).toHaveLength(1);
    expect(report.buckets[0]).toMatchObject({ accountId: "acct-a", attribution: "recorded", responses: 2 });
  });
});

describe("cca usage tokens: incremental cache", () => {
  it("given a second run with appended lines, when counted, then only the new bytes are read and nothing is counted twice", async () => {
    // Given
    const file = defaultSession(sandbox, "s1");
    await writeSession(file, [assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 })]);
    const first = await reportOf(sandbox);
    await appendSession(file, [assistantLine({ at: at("10:05:00"), messageId: "m2", output: 6 })]);
    // When
    const second = await reportOf(sandbox);
    const third = await reportOf(sandbox);
    // Then
    expect(first.scan).toMatchObject({ filesRead: 1, newResponses: 1 });
    expect(second.scan).toMatchObject({ filesRead: 1, newResponses: 1 });
    expect(second.buckets[0]).toMatchObject({ responses: 2, outputTokens: 11 });
    expect(third.scan).toMatchObject({ filesRead: 0, newResponses: 0 });
    expect(third.buckets[0]).toMatchObject({ responses: 2, outputTokens: 11 });
  });

  it("given an unfinished last line, when counted and then finished, then it is counted once it is complete", async () => {
    // Given
    const file = defaultSession(sandbox, "s1");
    const full = assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 });
    await writeSession(file, [assistantLine({ at: at("09:00:00"), messageId: "m0", output: 1 })]);
    await appendSession(file, []);
    await writeFile(file, `${await readFile(file, "utf8")}${full.slice(0, 40)}`, "utf8");
    const first = await reportOf(sandbox);
    // When
    await writeFile(file, `${await readFile(file, "utf8")}${full.slice(40)}\n`, "utf8");
    const second = await reportOf(sandbox);
    // Then
    expect(first.buckets[0]).toMatchObject({ responses: 1, outputTokens: 1 });
    expect(second.buckets[0]).toMatchObject({ responses: 2, outputTokens: 6 });
  });

  it("given Claude Code deleting old session files, when asked again, then the totals of the deleted days are still there", async () => {
    // Given
    const file = defaultSession(sandbox, "s1");
    await writeSession(file, [assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 })]);
    await reportOf(sandbox);
    // When
    await rm(file);
    const later = await reportOf(sandbox);
    const cacheOnly = await reportOf(sandbox, ["--no-scan"]);
    // Then
    expect(later.buckets[0]).toMatchObject({ day: DAY, outputTokens: 5 });
    expect(cacheOnly.buckets[0]).toMatchObject({ day: DAY, outputTokens: 5 });
    expect(cacheOnly.scan.refreshed).toBe(false);
  });

  it("given a file that shrank, when read again, then it is read from the start without counting twice", async () => {
    // Given
    const file = defaultSession(sandbox, "s1");
    const lines = [
      assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 }),
      assistantLine({ at: at("10:01:00"), messageId: "m2", output: 6 }),
    ];
    await writeSession(file, lines);
    await reportOf(sandbox);
    const rewritten = [assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 })];
    await writeSession(file, rewritten);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets[0]).toMatchObject({ responses: 2, outputTokens: 11 });
  });

  it("given the cache file, when saved, then it is private to the owner", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("10:00:00"), messageId: "m1" }),
    ]);
    // When
    await reportOf(sandbox);
    // Then
    expect((await stat(sandbox.paths.usageCacheFile)).mode & 0o777).toBe(0o600);
  });

  it("given a cache that cannot be read, when run, then it fails clearly and leaves the file untouched", async () => {
    // Given
    await mkdir(sandbox.home, { recursive: true });
    await writeFile(sandbox.paths.usageCacheFile, "{ broken", "utf8");
    // When
    const run = await runUsage(sandbox, ["--json"]);
    // Then
    expect(run.exitCode).toBe(1);
    const body = JSON.parse(run.out.join("")) as {
      version: number;
      error: { code: string; message: string };
    };
    expect(body.version).toBe(1);
    expect(body.error.message).toContain("left untouched");
    expect(run.err).toEqual([]);
    expect(await readFile(sandbox.paths.usageCacheFile, "utf8")).toBe("{ broken");
  });

  it("given a truncated tail that grows back, when counted, then the file does not break the count", async () => {
    // Given
    const file = defaultSession(sandbox, "s1");
    await writeSession(file, [assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 })]);
    await reportOf(sandbox);
    await truncate(file, 10);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report.buckets[0]).toMatchObject({ responses: 1, outputTokens: 5 });
  });
});

describe("cca usage tokens: command", () => {
  it("given the JSON output, when read, then it has the stable fields", async () => {
    // Given
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("10:00:00"), messageId: "m1" }),
    ]);
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(Object.keys(report)).toEqual([
      "version",
      "generatedAt",
      "from",
      "to",
      "timeZone",
      "coveredSince",
      "attribution",
      "scan",
      "buckets",
    ]);
    expect(Object.keys(report.attribution)).toEqual(["recorded", "timeline", "unknown"]);
    expect(Object.keys(report.buckets[0] ?? {})).toEqual([
      "day",
      "accountId",
      "model",
      "fast",
      "inferenceGeo",
      "attribution",
      "responses",
      "inputTokens",
      "outputTokens",
      "cacheWrite5mTokens",
      "cacheWrite1hTokens",
      "cacheReadTokens",
      "webSearchRequests",
    ]);
  });

  it("given no records, when run, then it reports an empty window and covers nothing", async () => {
    // When
    const report = await reportOf(sandbox);
    // Then
    expect(report).toMatchObject({ buckets: [], coveredSince: null });
    expect(report.attribution.unknown?.percent).toBe(0);
  });

  it("given no dates, when run, then the window is the 30 days up to today", async () => {
    // When
    const run = await runUsage(sandbox, ["--json"]);
    // Then
    const report = JSON.parse(run.out.join("\n")) as { from: string; to: string };
    expect(report).toMatchObject({ from: "2026-11-08", to: "2026-12-07" });
  });

  it("given the human output, when printed, then it shows totals and how sure the accounts are", async () => {
    // Given
    await journalSwap(sandbox, "acct-a", at("08:00:00"));
    await writeSession(defaultSession(sandbox, "s1"), [
      assistantLine({ at: at("10:00:00"), messageId: "m1", output: 5 }),
    ]);
    // When
    const run = await runUsage(sandbox, ["--from", "2026-12-01", "--to", "2026-12-07"]);
    // Then
    const text = run.out.join("\n");
    expect(text).toContain("By account");
    expect(text).toContain("acct-a");
    expect(text).toContain("0% measured, 100% estimated from the swap journal, 0% unknown");
  });

  it.each([
    [["--from", "yesterday"], "--from must be a day"],
    [["--to", "2026-13-40"], "--to must be a day"],
    [["--from", "2026-12-05", "--to", "2026-12-01"], "--from is after --to"],
    [["--timezone", "Not/AZone"], "is not a time zone"],
  ])("given %j, when run, then it fails with a plain message", async (argv, message) => {
    // When
    const run = await runUsage(sandbox, argv);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain(message);
  });
});
