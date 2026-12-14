import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCompleteLines } from "../src/usage/line-reader.js";
import { parseRecord } from "../src/usage/record-parser.js";
import { PLANTED } from "./registry-support.js";
import {
  assistantLine,
  CONVERSATION_SECRET,
  HASH_A,
  ownerLine,
  PRIVATE_PATH,
  userLine,
} from "./usage-support.js";

describe("usage record parser", () => {
  it("given an assistant record, when parsed, then it keeps the counters and nothing of the conversation", () => {
    // Given
    const line = assistantLine({
      at: "2026-12-01T10:00:00.000Z",
      input: 3,
      output: 7,
      cacheRead: 11,
      write5m: 5,
      write1h: 9,
      webSearch: 2,
    });
    // When
    const record = parseRecord(line);
    // Then
    expect(record).toMatchObject({
      kind: "response",
      model: "claude-model-a",
      fast: false,
      inferenceGeo: "global",
      counts: { input: 3, output: 7, cacheRead: 11, cacheWrite5m: 5, cacheWrite1h: 9, webSearch: 2 },
    });
    expect(JSON.stringify(record)).not.toContain(CONVERSATION_SECRET);
    expect(JSON.stringify(record)).not.toContain(PRIVATE_PATH);
    expect(JSON.stringify(record)).not.toContain("req-1");
  });

  it("given only the flat cache write counter, when parsed, then it counts as the five minute write", () => {
    // Given / When
    const record = parseRecord(assistantLine({ at: "2026-12-01T10:00:00.000Z", flatWrite: 40 }));
    // Then
    expect(record).toMatchObject({ counts: { cacheWrite5m: 40, cacheWrite1h: 0 } });
  });

  it("given fast mode, when parsed, then the response is marked fast", () => {
    expect(parseRecord(assistantLine({ at: "2026-12-01T10:00:00.000Z", speed: "fast" }))).toMatchObject({
      fast: true,
    });
  });

  it("given a session-owner record, when parsed, then only the 6 character hash is kept, never the uuid", () => {
    // Given / When
    const record = parseRecord(ownerLine(PLANTED.uuidA));
    // Then
    expect(record).toEqual({ kind: "owner", accountHash: HASH_A, sessionKey: expect.any(String) });
    expect(JSON.stringify(record)).not.toContain(PLANTED.uuidA);
  });

  it.each([
    ["a user record", userLine()],
    ["a line that is not JSON", `{"type":"assistant" ${CONVERSATION_SECRET}`],
    ["a synthetic response", assistantLine({ at: "2026-12-01T10:00:00.000Z", model: "<synthetic>" })],
    ["a response with a bad timestamp", assistantLine({ at: "not a date" })],
  ])("given %s, when parsed, then it is ignored", (_name, line) => {
    expect(parseRecord(line)).toBeNull();
  });
});

describe("usage line reader", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cca-usage-lines-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("given a file, when read, then it delivers every complete line with an exact end offset", async () => {
    // Given
    const file = join(dir, "a.jsonl");
    await writeFile(file, "one\ntwo\nthree\n", "utf8");
    const lines: string[] = [];
    // When
    const result = await readCompleteLines(file, 0, (line) => lines.push(line.toString()));
    // Then
    expect(lines).toEqual(["one", "two", "three"]);
    expect(result.endOffset).toBe(14);
  });

  it("given a last line with no newline, when read, then it waits and the offset stops before it", async () => {
    // Given
    const file = join(dir, "a.jsonl");
    await writeFile(file, "one\ntw", "utf8");
    const lines: string[] = [];
    // When
    const result = await readCompleteLines(file, 0, (line) => lines.push(line.toString()));
    // Then
    expect(lines).toEqual(["one"]);
    expect(result.endOffset).toBe(4);
  });

  it("given an offset, when read, then it starts there", async () => {
    // Given
    const file = join(dir, "a.jsonl");
    await writeFile(file, "one\ntwo\n", "utf8");
    const lines: string[] = [];
    // When
    const result = await readCompleteLines(file, 4, (line) => lines.push(line.toString()));
    // Then
    expect(lines).toEqual(["two"]);
    expect(result.endOffset).toBe(8);
  });

  it("given a line over the limit, when read, then it is skipped and the next line is intact", async () => {
    // Given
    const file = join(dir, "a.jsonl");
    await writeFile(file, `${"x".repeat(100)}\nok\n`, "utf8");
    const lines: string[] = [];
    // When
    const result = await readCompleteLines(file, 0, (line) => lines.push(line.toString()), 10);
    // Then
    expect(lines).toEqual(["ok"]);
    expect(result).toEqual({ endOffset: 104, oversizedLines: 1 });
  });

  it("given a line longer than one chunk, when read, then it is delivered whole", async () => {
    // Given
    const file = join(dir, "a.jsonl");
    const long = "y".repeat(3 * 1024 * 1024);
    await writeFile(file, `${long}\nend\n`, "utf8");
    const lengths: number[] = [];
    // When
    await readCompleteLines(file, 0, (line) => lengths.push(line.length));
    // Then
    expect(lengths).toEqual([long.length, 3]);
  });
});
