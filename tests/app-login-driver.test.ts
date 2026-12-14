import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { lineSourceFrom } from "../src/app/channel.js";
import { AppLoginRunner, isForwardableCode, nodeLoginSpawner, urlsIn } from "../src/app/login-driver.js";

describe("sign-in address detection", () => {
  it("given output with an address among words, when scanned, then only https addresses come out, without trailing punctuation", () => {
    // Given
    const text =
      "Open https://login.example.invalid/a?x=1&y=2. If it fails visit (https://other.example.invalid/b) or http://localhost:3000/cb now";
    // When / Then
    expect(urlsIn(text)).toEqual([
      "https://login.example.invalid/a?x=1&y=2",
      "https://other.example.invalid/b",
    ]);
  });

  it("given tokens that only look like addresses, when scanned, then they are ignored", () => {
    // Given / When / Then
    expect(urlsIn("https:// https://:80 ftp://x.invalid nothing here")).toEqual([]);
    expect(urlsIn(`https://x.invalid/${"a".repeat(5000)}`)).toEqual([]);
  });

  it.each([
    ["abc-123", true],
    ["", false],
    ["with\nbreak", false],
    ["bell\u0007", false],
    [" padded ", false],
    ["x".repeat(257), false],
    [42, false],
  ])("given the code %j, when checked, then forwardable is %s", (value, expected) => {
    // Given / When / Then
    expect(isForwardableCode(value)).toBe(expected);
  });
});

describe("the real login spawner", () => {
  it("given a program that prints an address in two pieces and reads a code, when driven, then the address is announced once, the code arrives on its standard input and the exit code is returned", async () => {
    // Given
    const script = [
      "process.stdout.write('Visit https://login.example.invalid/pa');",
      "setTimeout(() => process.stdout.write('th?state=1 to sign in\\n'), 30);",
      "process.stdin.once('data', (d) => { process.stdout.write('got ' + d.toString().trim().length + '\\n'); process.exit(0); });",
    ].join("");
    const input = new PassThrough();
    const lines = lineSourceFrom(input);
    const events: [string, unknown][] = [];
    const runner = new AppLoginRunner({
      spawner: nodeLoginSpawner,
      lines,
      emit: (event, data) => {
        events.push([event, data]);
        if (event === "code-required") input.write(`${JSON.stringify({ event: "code", value: "CODE-1" })}\n`);
      },
      purpose: "vault",
      timeoutMs: 5000,
      pollMs: 10,
    });
    // When
    const code = await runner.run({
      command: process.execPath,
      args: ["-e", script],
      env: {},
      cwd: process.cwd(),
    });
    // Then
    expect(code).toBe(0);
    expect(events.map(([name]) => name)).toEqual(["browser-url", "code-required", "code-received"]);
    expect(events[0]?.[1]).toEqual({ purpose: "vault", url: "https://login.example.invalid/path?state=1" });
    lines.close();
  });

  it("given a program that does not exist, when driven, then it is a login-failed error, not a crash", async () => {
    // Given
    const lines = lineSourceFrom(new PassThrough());
    const runner = new AppLoginRunner({
      spawner: nodeLoginSpawner,
      lines,
      emit: () => undefined,
      purpose: "vault",
      timeoutMs: 5000,
      pollMs: 10,
    });
    // When / Then
    await expect(
      runner.run({ command: "/nonexistent/claude-for-test", args: [], env: {}, cwd: process.cwd() }),
    ).rejects.toMatchObject({ code: "login-failed" });
    lines.close();
  });
});
