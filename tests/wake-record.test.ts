import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/auto/command-runner.js";
import { registerWakeCommands } from "../src/cli/wake-commands.js";
import { type CcaPaths, resolvePaths } from "../src/core/paths.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import {
  STALLED_MAX_SESSIONS,
  STALLED_TTL_MS,
  type StalledSession,
  StalledSessionStore,
} from "../src/wake/stalled-sessions.js";
import { parseStopEvent } from "../src/wake/stop-event.js";
import { MutableClock } from "./swap-helpers.js";

const NOW = new Date("2026-12-09T22:00:00.000Z");
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

async function lab() {
  const root = await mkdtemp(join(tmpdir(), "cca-wake-"));
  roots.push(root);
  const env = {
    CCA_HOME: join(root, "home"),
    CCA_USER_HOME: join(root, "user"),
    CCA_KEYCHAIN_BACKEND: "file",
  };
  const paths = resolvePaths(env);
  await mkdir(paths.home, { recursive: true });
  const clock = new MutableClock(NOW);
  return { root, env, paths, clock };
}

/** ps that knows a small process tree: hook shell (300) -> claude (200) -> terminal (100). */
class FakePs implements CommandRunner {
  readonly tree: Record<number, string> = {
    300: "200 /bin/sh",
    200: "100 /Applications/x/native-binary/claude",
  };
  fails = false;
  async run(command: string, args: readonly string[]): Promise<string> {
    if (command !== "ps") throw new Error("unexpected command");
    if (this.fails) throw new Error("ps failed");
    const line = this.tree[Number(args.at(-1))];
    if (line === undefined) throw new Error("no such process");
    return `${line}\n`;
  }
}

async function record(
  l: Awaited<ReturnType<typeof lab>>,
  stdin: string,
  pid: string | null = "300",
  commands: CommandRunner = new FakePs(),
): Promise<{ exitCode: number; out: string[]; err: string[] }> {
  const result = { exitCode: -1, out: [] as string[], err: [] as string[] };
  const program = new Command("cca").exitOverride();
  registerWakeCommands(program, {
    env: l.env,
    clock: l.clock,
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    commandRunner: commands,
    readStdin: async () => stdin,
  });
  await program.parseAsync(["wake", "record", ...(pid === null ? [] : ["--pid", pid])], { from: "user" });
  return result;
}

async function stored(paths: CcaPaths): Promise<StalledSession[]> {
  return new StalledSessionStore(paths.stalledSessionsFile, new MutableClock(NOW)).list();
}

async function activate(paths: CcaPaths, accountId: string): Promise<void> {
  await new SwapStateStore(swapStatePath(paths)).save({
    version: 1,
    activeAccountId: accountId,
    accounts: {},
    lastSwap: null,
  });
}

const EVENT = JSON.stringify({
  session_id: "11111111-2222-3333-4444-555555555555",
  cwd: "/work/app",
  transcript_path: "/home/u/.claude/projects/app/11111111.jsonl",
  hook_event_name: "StopFailure",
  error: "rate_limit",
});

describe("wake record: what is kept from the StopFailure event", () => {
  it("given a full event and an active account, when it is recorded, then the session keeps id, folder, transcript, claude pid, account and time", async () => {
    // Given
    const l = await lab();
    await activate(l.paths, "maitha-b");
    // When
    const run = await record(l, EVENT);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out).toEqual([]);
    expect(run.err).toEqual([]);
    expect(await stored(l.paths)).toEqual([
      {
        sessionId: "11111111-2222-3333-4444-555555555555",
        cwd: "/work/app",
        transcriptPath: "/home/u/.claude/projects/app/11111111.jsonl",
        pid: 200,
        accountId: "maitha-b",
        at: NOW.toISOString(),
        errorType: "rate_limit",
        wokenAt: null,
      },
    ]);
  });

  it("given only a session id, when it is recorded, then it is stored with the other fields empty", async () => {
    // Given
    const l = await lab();
    // When
    await record(l, '{"session_id":"only-id"}', null);
    // Then
    expect(await stored(l.paths)).toMatchObject([
      { sessionId: "only-id", cwd: null, transcriptPath: null, pid: null, accountId: null, errorType: null },
    ]);
  });

  it.each([
    ["an empty event", ""],
    ["invalid JSON", "{broken"],
    ["no session id", '{"cwd":"/work/app"}'],
    ["a numeric session id", '{"session_id":42}'],
    ["a session id with odd characters", '{"session_id":"a b;rm -rf"}'],
    ["a JSON array", "[]"],
    ["the literal null", "null"],
  ])(
    "given %s, when it is recorded, then nothing is written and the command still exits 0",
    async (_name, event) => {
      // Given
      const l = await lab();
      // When
      const run = await record(l, event);
      // Then
      expect(run.exitCode).toBe(0);
      expect(run.err).toEqual([]);
      await expect(stat(l.paths.stalledSessionsFile)).rejects.toThrow();
    },
  );

  it("given an event with conversation text and a token-looking field, when it is recorded, then none of that reaches the file", async () => {
    // Given
    const l = await lab();
    const event = JSON.stringify({
      session_id: "s-secret",
      cwd: "/work/app",
      last_assistant_message: "SECRET-CONVERSATION-TEXT",
      prompt: "SECRET-PROMPT",
      api_key: "sk-ant-SECRET-TOKEN",
      error: { type: "rate_limit", message: "SECRET-ERROR-MESSAGE" },
    });
    // When
    await record(l, event);
    // Then
    const text = await readFile(l.paths.stalledSessionsFile, "utf8");
    expect(text).not.toMatch(/SECRET/);
    expect(JSON.parse(text).sessions[0].errorType).toBe("rate_limit");
  });

  it("given a recorded session, when the file is checked, then it is private (0600)", async () => {
    // Given
    const l = await lab();
    // When
    await record(l, EVENT);
    // Then
    expect((await stat(l.paths.stalledSessionsFile)).mode & 0o777).toBe(0o600);
  });

  it("given the same session failing twice, when both are recorded, then there is one entry with the latest time and pid", async () => {
    // Given
    const l = await lab();
    await record(l, EVENT, "300");
    l.clock.advance(60_000);
    // When
    await record(l, EVENT, "200");
    // Then
    const sessions = await stored(l.paths);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.at).toBe(new Date(NOW.getTime() + 60_000).toISOString());
    expect(sessions[0]?.pid).toBe(200);
  });

  it("given 55 different sessions, when they are recorded, then only the 50 newest are kept", async () => {
    // Given
    const l = await lab();
    // When
    for (let index = 0; index < 55; index += 1) {
      await record(l, JSON.stringify({ session_id: `s${index}` }), null);
      l.clock.advance(1000);
    }
    // Then
    const sessions = await stored(l.paths);
    expect(sessions).toHaveLength(STALLED_MAX_SESSIONS);
    expect(sessions.some((session) => session.sessionId === "s0")).toBe(false);
    expect(sessions[0]?.sessionId).toBe("s54");
  });

  it("given a session older than 24 h, when a new one is recorded, then the old one is gone", async () => {
    // Given
    const l = await lab();
    await record(l, '{"session_id":"old"}', null);
    l.clock.advance(STALLED_TTL_MS + 1000);
    // When
    await record(l, '{"session_id":"new"}', null);
    // Then
    expect((await stored(l.paths)).map((session) => session.sessionId)).toEqual(["new"]);
  });

  it("given a ps that fails, when a session is recorded, then the pid given is kept", async () => {
    // Given
    const l = await lab();
    const ps = new FakePs();
    ps.fails = true;
    // When
    await record(l, EVENT, "300", ps);
    // Then
    expect((await stored(l.paths))[0]?.pid).toBe(300);
  });

  it("given a damaged registry file, when a session is recorded, then the file is replaced by a valid one", async () => {
    // Given
    const l = await lab();
    await writeFile(l.paths.stalledSessionsFile, "{{{{ not json");
    // When
    await record(l, EVENT);
    // Then
    expect(await stored(l.paths)).toHaveLength(1);
  });
});

describe("wake record: reading the event", () => {
  it("given the camelCase spelling of the fields, when it is parsed, then they are read", () => {
    // Given / When
    const event = parseStopEvent('{"sessionId":"abc","transcriptPath":"/t.jsonl","error_type":"rate_limit"}');
    // Then
    expect(event).toEqual({
      sessionId: "abc",
      cwd: null,
      transcriptPath: "/t.jsonl",
      errorType: "rate_limit",
    });
  });

  it("given an error given as free text with spaces, when it is parsed, then it is not kept as an error kind", () => {
    // Given / When
    const event = parseStopEvent('{"session_id":"abc","error":"You have hit your limit, resets 3pm"}');
    // Then
    expect(event?.errorType).toBeNull();
  });
});
