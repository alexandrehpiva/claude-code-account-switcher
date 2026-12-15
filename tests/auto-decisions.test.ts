import { writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { FakeCommands, runCca, setup } from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

const decisionLine = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    version: 1,
    at: "2026-12-15T14:00:00.000Z",
    type: "auto.decision",
    action: "keep",
    reason: "active-within-limit",
    from: "work-a",
    to: null,
    folder: "",
    thresholdPercent: 85,
    fiveHourPercent: null,
    blocked: false,
    applied: false,
    message: "Staying on work-a.",
    worstPercent: 40,
    unattended: true,
    origin: "scheduled",
    ...over,
  });

async function decisions(lab: Lab, args: string[] = []) {
  const run = await runCca(lab, new FakeCommands(), ["decisions", "--json", ...args]);
  return { run, json: run.out.length === 0 ? null : JSON.parse(run.out.join("\n")) };
}

describe("cca auto decisions", () => {
  it("given keep, swap and undecided events, when listing, then they come newest first with the contract shape", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(
      lab.paths.eventsFile,
      `${[
        decisionLine({ at: "2026-12-15T14:00:00.000Z" }),
        decisionLine({
          at: "2026-12-15T14:05:00.000Z",
          action: "swap",
          reason: "exit-threshold",
          to: "work-b",
          applied: true,
          worstPercent: 88,
          message: "Leaving work-a.",
          rejected: [{ accountId: "work-d", reason: "low-slack" }],
        }),
        decisionLine({
          at: "2026-12-15T14:10:00.000Z",
          action: "undecided",
          reason: "active-not-measured",
          from: null,
        }),
      ].join("\n")}\n`,
    );
    // When
    const { run, json } = await decisions(lab);
    // Then
    expect(run.exitCode).toBe(0);
    expect(json.version).toBe(1);
    expect(json.decisions.map((entry: { action: string }) => entry.action)).toEqual([
      "undecided",
      "swap",
      "keep",
    ]);
    expect(json.decisions[1]).toEqual({
      at: "2026-12-15T14:05:00.000Z",
      action: "swap",
      reason: "exit-threshold",
      from: "work-a",
      to: "work-b",
      applied: true,
      unattended: true,
      origin: "scheduled",
      worstPercent: 88,
      message: "Leaving work-a.",
      rejected: [{ accountId: "work-d", reason: "low-slack" }],
    });
    expect(Object.keys(json.decisions[1])).toEqual([
      "at",
      "action",
      "reason",
      "from",
      "to",
      "applied",
      "unattended",
      "origin",
      "worstPercent",
      "message",
      "rejected",
    ]);
  });

  it("given an event written by an older version, when listing, then origin and worstPercent are absent and the rest has defaults", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const old = JSON.parse(decisionLine());
    delete old.origin;
    delete old.worstPercent;
    delete old.unattended;
    await writeFile(lab.paths.eventsFile, `${JSON.stringify(old)}\n`);
    // When
    const { json } = await decisions(lab);
    // Then
    expect(json.decisions[0]).toEqual({
      at: "2026-12-15T14:00:00.000Z",
      action: "keep",
      reason: "active-within-limit",
      from: "work-a",
      to: null,
      applied: false,
      unattended: false,
      message: "Staying on work-a.",
      rejected: [],
    });
  });

  it("given a rotated file, when the limit needs more than the live file holds, then it continues into the rotated one in order", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(
      lab.paths.eventsFile,
      `${decisionLine({ at: "2026-12-15T12:00:00.000Z", reason: "c" })}\n`,
    );
    await writeFile(
      `${lab.paths.eventsFile}.1`,
      `${decisionLine({ at: "2026-12-15T10:00:00.000Z", reason: "a" })}\n${decisionLine({ at: "2026-12-15T11:00:00.000Z", reason: "b" })}\n`,
    );
    // When
    const all = await decisions(lab);
    const two = await decisions(lab, ["--limit", "2"]);
    // Then
    expect(all.json.decisions.map((entry: { reason: string }) => entry.reason)).toEqual(["c", "b", "a"]);
    expect(two.json.decisions.map((entry: { reason: string }) => entry.reason)).toEqual(["c", "b"]);
  });

  it("given more events than the default, when listing without a limit, then 20 come back", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const lines = Array.from({ length: 25 }, (_, index) => decisionLine({ reason: `r${index}` }));
    await writeFile(lab.paths.eventsFile, `${lines.join("\n")}\n`);
    // When
    const { json } = await decisions(lab);
    // Then
    expect(json.decisions).toHaveLength(20);
    expect(json.decisions[0].reason).toBe("r24");
  });

  it("given broken lines, other event types and repairs, when listing, then only decisions come back and nothing throws", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(
      lab.paths.eventsFile,
      [
        "not json at all",
        '{"type":"auto.decision"',
        "",
        JSON.stringify({
          type: "auto.swap",
          at: "x",
          action: "committed",
          reason: "swap-committed",
          message: "m",
        }),
        decisionLine({ action: "heal", reason: "vault-copy-healed" }),
        decisionLine({ reason: "kept" }),
        JSON.stringify({ type: "auto.decision", action: "keep" }),
      ].join("\n"),
    );
    // When
    const { run, json } = await decisions(lab);
    // Then
    expect(run.exitCode).toBe(0);
    expect(json.decisions.map((entry: { reason: string }) => entry.reason)).toEqual(["kept"]);
  });

  it("given the guard paused swapping, when listing, then the paused event reads as a keep with its reason", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.eventsFile, `${decisionLine({ action: "paused", reason: "guard-paused" })}\n`);
    // When
    const { json } = await decisions(lab);
    // Then
    expect(json.decisions[0]).toMatchObject({ action: "keep", reason: "guard-paused" });
  });

  it("given no events file, when listing, then it answers an empty list", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { run, json } = await decisions(lab);
    // Then
    expect(run.exitCode).toBe(0);
    expect(json).toEqual({ version: 1, decisions: [] });
  });

  it.each(["0", "201", "-3", "abc", "1.5", ""])(
    "given --limit %s, when listing, then it is an invalid-value envelope with exit code 2",
    async (value) => {
      // Given
      const lab = await setup([{ id: "a", cls: "work" }]);
      // When
      const { run, json } = await decisions(lab, ["--limit", value]);
      // Then
      expect(run.exitCode).toBe(2);
      expect(json.error.code).toBe("invalid-value");
    },
  );

  it("given the limit 200, when listing, then it is accepted", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const { run } = await decisions(lab, ["--limit", "200"]);
    // Then
    expect(run.exitCode).toBe(0);
  });

  it("given no --json, when listing, then it prints one readable line per decision", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    await writeFile(lab.paths.eventsFile, `${decisionLine()}\n`);
    // When
    const run = await runCca(lab, new FakeCommands(), ["decisions"]);
    // Then
    expect(run.out[0]).toContain("keep  active-within-limit  work-a -> -");
  });
});
