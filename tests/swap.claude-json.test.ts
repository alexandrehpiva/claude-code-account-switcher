import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readOauthAccount, removeIfEmpty, replaceOauthAccount } from "../src/swap/claude-json.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop() ?? "", { recursive: true, force: true });
  }
});

async function tempFile(content?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cca-cj-"));
  dirs.push(dir);
  const file = join(dir, ".claude.json");
  if (content !== undefined) {
    await writeFile(file, content, { mode: 0o600 });
  }
  return file;
}

describe("replaceOauthAccount", () => {
  it("given a file with several keys and 4-space indentation, when replacing only oauthAccount, then the rest and the indentation stay", async () => {
    // Given
    const file = await tempFile(
      `${JSON.stringify({ x: 1, oauthAccount: { accountUuid: "old" }, y: [1, 2] }, null, 4)}\n`,
    );
    // When
    await replaceOauthAccount(file, { accountUuid: "new" });
    // Then
    const text = await readFile(file, "utf8");
    expect(JSON.parse(text)).toEqual({ x: 1, oauthAccount: { accountUuid: "new" }, y: [1, 2] });
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["x", "oauthAccount", "y"]);
    expect(text.split("\n")[1]?.startsWith('    "')).toBe(true);
    expect(text.endsWith("\n")).toBe(true);
  });

  it("given a single-line file with no trailing newline, when replacing, then it stays single-line", async () => {
    // Given
    const file = await tempFile(JSON.stringify({ a: 1 }));
    // When
    await replaceOauthAccount(file, { accountUuid: "n" });
    // Then
    expect(await readFile(file, "utf8")).toBe('{"a":1,"oauthAccount":{"accountUuid":"n"}}');
  });

  it("given a missing file, when writing, then it creates it with mode 0600 and, when the key is removed, deletes the empty file", async () => {
    // Given
    const file = await tempFile();
    // When
    await replaceOauthAccount(file, { accountUuid: "n" });
    // Then
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await readOauthAccount(file)).oauthAccount).toEqual({ accountUuid: "n" });
    // When
    await replaceOauthAccount(file, undefined);
    await removeIfEmpty(file);
    // Then
    expect((await readOauthAccount(file)).exists).toBe(false);
  });

  it("given invalid JSON, when writing, then it throws and the file stays intact", async () => {
    // Given
    const file = await tempFile("{ broken");
    // When / Then
    await expect(replaceOauthAccount(file, { accountUuid: "n" })).rejects.toThrow(/valid JSON/);
    expect(await readFile(file, "utf8")).toBe("{ broken");
  });
});
