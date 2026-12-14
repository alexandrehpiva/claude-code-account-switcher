import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { StalledSessionStore } from "../src/wake/stalled-sessions.js";
import {
  activeId,
  enable,
  enableWaiting,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
} from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";
import { FakeLauncher } from "./wake-support.js";

const SCHEDULED = [...UNATTENDED, "--scheduled"];
const ALARM_SESSION = "00000000-0000-4000-8000-0000000000aa";
const STOPPED_ONE = "11111111-1111-4111-8111-111111111111";
const STOPPED_TWO = "22222222-2222-4222-8222-222222222222";
const THREE = [
  { id: "a", cls: "work" as const },
  { id: "b", cls: "work" as const },
  { id: "c", cls: "work" as const },
];

function epochIn(lab: Lab, seconds: number): number {
  return Math.round(lab.clock.now().getTime() / 1000) + seconds;
}

/** Every account at 100%: `a` returns in 60 min, `b` in 10 min and `c` in 30 min. */
async function allSpent(lab: Lab): Promise<void> {
  await seedUsage(lab, "a", 100, undefined, epochIn(lab, 3600));
  await seedUsage(lab, "b", 100, undefined, epochIn(lab, 600));
  await seedUsage(lab, "c", 100, undefined, epochIn(lab, 1800));
}

async function setAlarmSession(lab: Lab, extra: Record<string, unknown> = {}): Promise<void> {
  const { readFile } = await import("node:fs/promises");
  const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
  await writeFile(
    lab.paths.autoConfigFile,
    JSON.stringify({ ...config, alarmSessionId: ALARM_SESSION, ...extra }),
  );
}

function questions(commands: FakeCommands) {
  return commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("question"));
}

/** Two sessions the limit stopped, each with a short synthetic transcript (the content must never reach the alarm). */
async function stopSessions(lab: Lab): Promise<void> {
  const folder = join(lab.paths.userHome, ".claude", "projects", "-work-app");
  await mkdir(folder, { recursive: true });
  const secretLine = "SYNTHETIC-PRIVATE-PROMPT-TEXT";
  const first = join(folder, `${STOPPED_ONE}.jsonl`);
  await writeFile(
    first,
    `${JSON.stringify({ type: "user", message: { role: "user", content: secretLine } })}\n${JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: secretLine },
          {
            type: "tool_use",
            name: "Edit",
            input: { file_path: "/work/app/src/service.ts", new_string: secretLine },
          },
        ],
      },
    })}\n`,
  );
  const second = join(folder, `${STOPPED_TWO}.jsonl`);
  await writeFile(
    second,
    `${JSON.stringify({ type: "user", message: { role: "user", content: secretLine } })}\n`,
  );
  const store = new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock);
  const at = new Date(lab.clock.now().getTime() - 5 * 60_000).toISOString();
  await store.record({
    sessionId: STOPPED_ONE,
    cwd: "/work/app",
    transcriptPath: first,
    pid: null,
    accountId: "a",
    at,
  });
  await store.record({
    sessionId: STOPPED_TWO,
    cwd: "/work/api",
    transcriptPath: second,
    pid: null,
    accountId: "a",
    at,
  });
}

describe("every account spent: move to the first one to return", () => {
  it("given every account spent and the active one returning last, when the job runs twice, then the slot moves to the account that returns first and the warning goes out once", async () => {
    // Given
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await allSpent(lab);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("Every Claude Code account is spent");
    expect(commands.messages[0]).toContain("b");
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps).toHaveLength(1);
  });

  it("given the move to the first return switched off, when every account is spent, then the active one stays and the job only waits", async () => {
    // Given
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    await allSpent(lab);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
  });
});

describe("every account spent: the job keeps measuring", () => {
  it("given every account spent, when the scheduled job ticks for 40 min, then the next check is never beyond checkMax and the others are measured about every minute", async () => {
    // Given
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    await allSpent(lab);
    const store = new AutoStateStore(lab.paths.autoStateFile);
    const measuredAt: string[] = [];
    // When
    for (let minute = 0; minute < 40; minute += 1) {
      await runCca(lab, commands, SCHEDULED);
      const state = await store.load();
      const gap = state.nextCheckAt === null ? 0 : Date.parse(state.nextCheckAt) - lab.clock.now().getTime();
      expect(gap).toBeLessThanOrEqual(300_000);
      if (state.lastMeasuredAt !== null && !measuredAt.includes(state.lastMeasuredAt))
        measuredAt.push(state.lastMeasuredAt);
      if (minute < 9) expect((await store.load()).exhaustedSince).not.toBeNull();
      lab.clock.advance(60_000);
    }
    // Then: it kept measuring through the whole stretch (never went quiet for longer than checkMax)
    const times = measuredAt.map((iso) => Date.parse(iso));
    expect(times.length).toBeGreaterThanOrEqual(8);
    for (let index = 1; index < times.length; index += 1) {
      expect((times[index] ?? 0) - (times[index - 1] ?? 0)).toBeLessThanOrEqual(300_000 + 60_000);
    }
  });
});

describe("an account returns: one alarm with the stopped sessions, nothing woken", () => {
  it("given the slot on the first account to return and sessions stopped by the limit, when its reset passes, then ONE question alarm lists the sessions with the resume command and nothing is woken", async () => {
    // Given
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await setAlarmSession(lab);
    await allSpent(lab);
    await runCca(lab, commands, UNATTENDED);
    expect(await activeId(lab)).toBe("b");
    await stopSessions(lab);
    const launcher = new FakeLauncher();
    // When
    lab.clock.advance(11 * 60_000);
    await seedUsage(lab, "b", 4, 4, epochIn(lab, 5 * 3600));
    await runCca(lab, commands, UNATTENDED, { wakeLauncher: launcher });
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED, { wakeLauncher: launcher });
    // Then
    const alarms = questions(commands);
    expect(alarms).toHaveLength(1);
    expect(alarms[0]?.args).toEqual([
      "notify",
      "--kind",
      "question",
      "--session",
      ALARM_SESSION,
      "--text",
      "-",
    ]);
    const text = alarms[0]?.input ?? "";
    expect(text).toContain(STOPPED_ONE);
    expect(text).toContain(STOPPED_TWO);
    expect(text).toContain("app");
    expect(text).toContain(`cd '/work/app' && claude --resume ${STOPPED_ONE}`);
    expect(text).toContain("last action: Edit service.ts");
    expect(text).toContain("not woken");
    expect(text).not.toContain("SYNTHETIC-PRIVATE-PROMPT-TEXT");
    expect(
      commands.messages.filter((message) => message.includes(STOPPED_ONE) || message.includes(STOPPED_TWO)),
    ).toHaveLength(1);
    expect(launcher.requests).toEqual([]);
  });

  it("given the active account blocked while another returns, when the return is measured, then the slot swaps at once and ONE alarm goes out", async () => {
    // Given
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    await setAlarmSession(lab);
    await allSpent(lab);
    await runCca(lab, commands, UNATTENDED);
    expect(await activeId(lab)).toBe("a");
    await stopSessions(lab);
    const launcher = new FakeLauncher();
    // When
    lab.clock.advance(11 * 60_000);
    await seedUsage(lab, "b", 3, 3, epochIn(lab, 5 * 3600));
    await runCca(lab, commands, UNATTENDED, { wakeLauncher: launcher });
    // Then
    expect(await activeId(lab)).toBe("b");
    const alarms = questions(commands);
    expect(alarms).toHaveLength(1);
    expect(alarms[0]?.input).toContain(`claude --resume ${STOPPED_TWO}`);
    expect(alarms[0]?.input).toContain("moved to");
    expect(
      commands.messages.filter((message) => message.includes(STOPPED_ONE) || message.includes(STOPPED_TWO)),
    ).toHaveLength(1);
    expect(launcher.requests).toEqual([]);
  });
});

describe("deterministic overflow signals", () => {
  async function calmLab() {
    const lab = await setup(THREE);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 20, 10, epochIn(lab, 3 * 3600));
    await seedUsage(lab, "b", 5, 5, epochIn(lab, 3 * 3600));
    await seedUsage(lab, "c", 30, 5, epochIn(lab, 3 * 3600));
    await runCca(lab, commands, SCHEDULED);
    expect(await activeId(lab)).toBe("a");
    return { lab, commands };
  }

  it("given a header capture with status rejected on the active account, when the next tick arrives before the check is due, then it swaps at once", async () => {
    // Given
    const { lab, commands } = await calmLab();
    lab.clock.advance(60_000);
    await writeFile(
      join(lab.paths.home, "meter-input", "a.txt"),
      [
        "anthropic-ratelimit-unified-status: rejected",
        "anthropic-ratelimit-unified-5h-utilization: 0.40",
        `anthropic-ratelimit-unified-5h-reset: ${epochIn(lab, 3600)}`,
      ].join("\n"),
    );
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).not.toBe("a");
  });

  it("given a header capture with utilization at 1.0 on the active account, when the next tick arrives, then it swaps at once", async () => {
    // Given
    const { lab, commands } = await calmLab();
    lab.clock.advance(60_000);
    await seedUsage(lab, "a", 100, 10, epochIn(lab, 3600));
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).not.toBe("a");
  });

  it("given a session transcript that records a rejected rate limit, when the next tick arrives before the check is due, then it measures at once and swaps", async () => {
    // Given
    const { lab, commands } = await calmLab();
    lab.clock.advance(60_000);
    await seedUsage(lab, "a", 100, 10, epochIn(lab, 3600));
    const folder = join(lab.paths.userHome, ".claude", "projects", "-work-app");
    await mkdir(folder, { recursive: true });
    const file = join(folder, `${STOPPED_ONE}.jsonl`);
    const when = new Date(lab.clock.now().getTime() - 5_000);
    await writeFile(
      file,
      `${JSON.stringify({
        type: "system",
        timestamp: when.toISOString(),
        cwd: "/work/app",
        rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: epochIn(lab, 3600) },
      })}\n`,
    );
    await utimes(file, when, when);
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    expect(await activeId(lab)).not.toBe("a");
    const stalled = await new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock).list();
    expect(stalled.map((session) => session.sessionId)).toEqual([STOPPED_ONE]);
  });

  it("given a transcript with a 429 api error record, when the scheduled tick runs, then the session is recorded as stopped by the limit", async () => {
    // Given
    const { lab, commands } = await calmLab();
    lab.clock.advance(60_000);
    const folder = join(lab.paths.userHome, ".claude", "projects", "-work-api");
    await mkdir(folder, { recursive: true });
    const file = join(folder, `${STOPPED_TWO}.jsonl`);
    const when = new Date(lab.clock.now().getTime() - 5_000);
    await writeFile(
      file,
      `${JSON.stringify({
        type: "assistant",
        timestamp: when.toISOString(),
        cwd: "/work/api",
        isApiErrorMessage: true,
        apiErrorStatus: 429,
        apiErrorType: "rate_limit_error",
      })}\n`,
    );
    await utimes(file, when, when);
    // When
    await runCca(lab, commands, SCHEDULED);
    // Then
    const stalled = await new StalledSessionStore(lab.paths.stalledSessionsFile, lab.clock).list();
    expect(stalled[0]).toMatchObject({ sessionId: STOPPED_TWO, cwd: "/work/api", errorType: "rate_limit" });
  });
});
