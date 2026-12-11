import { describe, expect, it } from "vitest";
import { parseResetText, parseUsageOutput, usageLinesToSample } from "../src/meter/usage-parser.js";
import { NOW } from "./registry-support.js";

const ZONE = "America/Sao_Paulo";

/** Format of `claude -p /usage`, with tips and a ranking that must be ignored. */
const USAGE_OUTPUT = [
  "Usage",
  "Current session: 42% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)",
  "Current week (all models): 31% used · resets Dec 12 at 9:30am (America/Sao_Paulo)",
  "Current week (Opus): 12% used · resets Dec 12 at 9:30am (America/Sao_Paulo)",
  "Tip: use /compact to save context",
  "Top sessions: some-project 80%",
].join("\n");

describe("meter: /usage parsing", () => {
  it("given the current /usage format with elapsed-time segments, when parsing, then percentages and resets are read", () => {
    // Given
    const output = [
      "You are currently using your subscription to power your Claude Code usage",
      "",
      "Current session: 23% used · 19m of 5h · resets Dec 11 at 7:10pm (America/Sao_Paulo)",
      "Current week (all models): 99% used · day 3 of 7 · resets Dec 16 at 9am (America/Sao_Paulo)",
      "Current week (Fable): 0% used · resets Dec 16 at 9am (America/Sao_Paulo)",
      "Last 24h · 13296 requests · 111 sessions",
      "  91%  Review sessions active over many hours",
    ].join("\n");

    // When
    const lines = parseUsageOutput(output);
    const sample = usageLinesToSample(lines, { accountId: "a", now: NOW, source: "usage-command" });

    // Then
    expect(lines.map((line) => [line.kind, line.usedPercent])).toEqual([
      ["session", 23],
      ["week", 99],
      ["week_model", 0],
    ]);
    expect(sample).toMatchObject({ fiveHourPercent: 23, weeklyPercent: 99, blocked: false });
    expect(sample?.weeklyResetsAt).toBe("2026-12-16T12:00:00.000Z");
  });

  it("given the Session (5hr) / Weekly (7 day) / Weekly Fable headings, when parsing, then they map to session, week and per-model week", () => {
    // Given
    const output = [
      "Session (5hr): 12% used · resets 7:10pm (America/Sao_Paulo)",
      "Weekly (7 day): 100% used · resets Dec 16 at 9am (America/Sao_Paulo)",
      "Weekly Fable: 3% used · resets Dec 16 at 9am (America/Sao_Paulo)",
    ].join("\n");

    // When
    const lines = parseUsageOutput(output);

    // Then
    expect(lines.map((line) => [line.kind, line.usedPercent])).toEqual([
      ["session", 12],
      ["week", 100],
      ["week_model", 3],
    ]);
    expect(usageLinesToSample(lines, { accountId: "a", now: NOW, source: "usage-command" })?.blocked).toBe(
      true,
    );
  });

  it("given /usage output, when parsing, then it recognizes session, week and per-model week and ignores the rest", () => {
    // When
    const lines = parseUsageOutput(USAGE_OUTPUT);

    // Then
    expect(lines.map((line) => [line.kind, line.label, line.usedPercent])).toEqual([
      ["session", "", 42],
      ["week", "all models", 31],
      ["week_model", "Opus", 12],
    ]);
    expect(lines[0]).toMatchObject({ resetText: "Dec 7 at 6:00pm", timeZone: "America/Sao_Paulo" });
  });

  it("given /usage output, when turned into a sample, then percentages and resets are ISO UTC (zone named in the text)", () => {
    // When
    const sample = usageLinesToSample(parseUsageOutput(USAGE_OUTPUT), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
    });

    // Then
    expect(sample).toEqual({
      accountId: "a",
      measuredAt: "2026-12-07T15:00:00.000Z",
      source: "usage-command",
      fiveHourPercent: 42,
      fiveHourResetsAt: "2026-12-07T21:00:00.000Z",
      weeklyPercent: 31,
      weeklyResetsAt: "2026-12-12T12:30:00.000Z",
      blocked: false,
    });
  });

  it("given 100% used in the window, when turned into a sample, then the account is reported as blocked", () => {
    // Given
    const output = "Current session: 100% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";

    // When
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
    });

    // Then
    expect(sample?.blocked).toBe(true);
  });

  it("given output with no recognized line, when turned into a sample, then it returns null", () => {
    // When / Then
    expect(
      usageLinesToSample(parseUsageOutput("new format\nnothing known"), {
        accountId: "a",
        now: NOW,
        source: "usage-command",
      }),
    ).toBeNull();
  });

  it("given a reset without a time zone, when turned into a sample, then it uses the given default time zone", () => {
    // Given
    const output = "Current session: 10% used · resets Dec 7 at 6:00pm";

    // When
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: "a",
      now: NOW,
      source: "usage-command",
      defaultTimeZone: "UTC",
    });

    // Then
    expect(sample?.fiveHourResetsAt).toBe("2026-12-07T18:00:00.000Z");
  });

  it("given only a time (9:30am) that already passed today, when parsing the reset, then it means the next day", () => {
    // When
    const reset = parseResetText("9:30am", NOW, ZONE);

    // Then
    expect(reset?.toISOString()).toBe("2026-12-08T12:30:00.000Z");
  });

  it("given a date far in the past, when parsing the reset, then it assumes the next year", () => {
    // When
    const reset = parseResetText("Jan 3 at 9:00am", NOW, ZONE);

    // Then
    expect(reset?.toISOString()).toBe("2027-01-03T12:00:00.000Z");
  });

  it("given a day without a time, when parsing the reset, then it means the end of the day; an unknown format becomes null", () => {
    // When / Then
    expect(parseResetText("Dec 9", NOW, ZONE)?.toISOString()).toBe("2026-12-10T02:59:00.000Z");
    expect(parseResetText("whenever", NOW, ZONE)).toBeNull();
  });
});
