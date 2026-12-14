import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { limitRecordOf } from "../src/wake/limit-scan.js";
import { lastActionOf, resumeCommandOf } from "../src/wake/session-brief.js";

async function transcript(lines: unknown[]): Promise<{ file: string; done: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "cca-brief-"));
  const file = join(dir, "s.jsonl");
  await writeFile(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return { file, done: () => rm(dir, { recursive: true, force: true }) };
}

const tool = (name: string, input: Record<string, unknown>) => ({
  type: "assistant",
  message: {
    content: [
      { type: "text", text: "PRIVATE-TEXT" },
      { type: "tool_use", name, input },
    ],
  },
});

describe("last action of a stopped session", () => {
  it("given an Edit of a normal file, when described, then only the tool and the bare file name appear", async () => {
    // Given
    const { file, done } = await transcript([
      tool("Edit", { file_path: "/a/b/service.ts", new_string: "PRIVATE-TEXT" }),
    ]);
    // When
    const action = await lastActionOf(file);
    await done();
    // Then
    expect(action).toBe("Edit service.ts");
  });

  it("given an Edit of a file whose name looks like a secret, when described, then the name is hidden", async () => {
    // Given
    const { file, done } = await transcript([tool("Write", { file_path: "/a/.env" })]);
    // When
    const action = await lastActionOf(file);
    await done();
    // Then
    expect(action).toBe("Write");
  });

  it("given a Bash call, when described, then the command is never shown", async () => {
    // Given
    const { file, done } = await transcript([
      tool("Bash", { command: "curl -H 'Authorization: FICT-private-text'" }),
    ]);
    // When
    const action = await lastActionOf(file);
    await done();
    // Then
    expect(action).toBe("Bash");
  });

  it("given a transcript that ends on a user message, when described, then it says it was waiting for the model", async () => {
    // Given
    const { file, done } = await transcript([{ type: "user", message: { content: "PRIVATE-TEXT" } }]);
    // When
    const action = await lastActionOf(file);
    await done();
    // Then
    expect(action).toBe("waiting for the model's answer");
  });

  it("given no readable transcript, when described, then it is null", async () => {
    expect(await lastActionOf(null)).toBeNull();
    expect(await lastActionOf("/does/not/exist.jsonl")).toBeNull();
  });
});

describe("resume command", () => {
  const base = {
    sessionId: "abc-123",
    transcriptPath: null,
    pid: null,
    accountId: null,
    at: "2026-12-09T22:00:00.000Z",
    errorType: null,
    wokenAt: null,
  };

  it("given a folder, when built, then it enters the folder and resumes the session", () => {
    expect(resumeCommandOf({ ...base, cwd: "/work/app" })).toBe("cd '/work/app' && claude --resume abc-123");
  });

  it("given an unsafe session id, when built, then there is no command", () => {
    expect(resumeCommandOf({ ...base, sessionId: "x; rm -rf", cwd: "/work/app" })).toBeNull();
  });
});

describe("limit records in a transcript", () => {
  it("given a rate_limit_event rejected, when read, then the window and the reset are kept", () => {
    const line = JSON.stringify({
      timestamp: "2026-12-09T22:00:00.000Z",
      cwd: "/w",
      rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 1796000000 },
    });
    expect(limitRecordOf(line)).toMatchObject({ cwd: "/w", window: "five_hour" });
  });

  it("given a rate_limit_event allowed, when read, then it is not a limit", () => {
    const line = JSON.stringify({
      timestamp: "2026-12-09T22:00:00.000Z",
      rate_limit_info: { status: "allowed" },
    });
    expect(limitRecordOf(line)).toBeNull();
  });

  it("given an ordinary record that merely mentions the words, when read, then it is not a limit", () => {
    const line = JSON.stringify({
      timestamp: "2026-12-09T22:00:00.000Z",
      type: "user",
      message: { content: "what is a rate_limit?" },
    });
    expect(limitRecordOf(line)).toBeNull();
  });
});
