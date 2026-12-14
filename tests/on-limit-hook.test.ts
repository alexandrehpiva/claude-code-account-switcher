import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/** The hook is POSIX sh: it must behave the same under every shell that can stand in for /bin/sh. */
const SHELLS = ["/bin/sh", "/bin/dash", "/bin/bash"].filter((candidate) => existsSync(candidate));
let shell = "/bin/sh";
const HOOK = join(import.meta.dirname, "..", "scripts", "on-limit-hook.sh");
/** A burst must count as one even when a slow machine spreads it over several seconds. */
const BURST_ENV = { CCA_HOOK_DEBOUNCE_SECONDS: "600" };

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    // The hook leaves detached children that may still be writing here, so the removal is retried.
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
});

/** A project folder whose `dist/cli/main.js` only records that it was started. */
async function project() {
  const root = await mkdtemp(join(tmpdir(), "cca-hook-"));
  temporaryDirs.push(root);
  await mkdir(join(root, "scripts"), { recursive: true });
  await mkdir(join(root, "dist", "cli"), { recursive: true });
  await copyFile(HOOK, join(root, "scripts", "on-limit-hook.sh"));
  const home = join(root, "home");
  const launches = join(root, "launches.txt");
  const records = join(root, "records.jsonl");
  // `auto ...` launches are logged one line each; `wake record` is logged with its stdin, after an optional delay.
  await writeFile(
    join(root, "dist", "cli", "main.js"),
    `const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv[0] === "wake") {
  const stdin = fs.readFileSync(0, "utf8");
  const delay = Number(process.env.FAKE_RECORD_DELAY_MS || 0);
  setTimeout(() => {
    fs.appendFileSync(${JSON.stringify(records)}, JSON.stringify({ argv, stdin }) + "\\n");
    if (process.env.FAKE_RECORD_FAILS) process.exit(3);
  }, delay);
} else {
  fs.appendFileSync(${JSON.stringify(launches)}, argv.join(" ") + "\\n");
}
`,
  );
  return { root, home, launches, records };
}

function fire(
  root: string,
  home: string,
  extraEnv: Record<string, string> = {},
  event = '{"event":"StopFailure"}',
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, [join(root, "scripts", "on-limit-hook.sh")], {
      env: { PATH: process.env.PATH ?? "", CCA_HOME: home, CCA_NODE: process.execPath, ...extraEnv },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
    child.stdin.end(event);
  });
}

async function launchedCount(file: string, expected: number): Promise<number> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    const lines = text.split("\n").filter((line) => line !== "");
    if (lines.length >= expected) return lines.length;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return (await readFile(file, "utf8").catch(() => "")).split("\n").filter((line) => line !== "").length;
}

describe.each(SHELLS)("limit hook under %s: one run per burst of failures", (shellPath) => {
  beforeEach(() => {
    shell = shellPath;
  });

  it("given nine sessions failing at once, when the hook fires nine times, then one run is started with --limit-hit and every hook exits 0", async () => {
    // Given
    const { root, home, launches } = await project();
    // When
    const codes = await Promise.all(Array.from({ length: 9 }, () => fire(root, home, BURST_ENV)));
    // Then
    expect(codes).toEqual(Array.from({ length: 9 }, () => 0));
    expect(await launchedCount(launches, 1)).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await readFile(launches, "utf8")).trim()).toBe("auto --apply --unattended --limit-hit");
  });

  it("given the previous launch older than the debounce, when the hook fires again, then a new run is started", async () => {
    // Given
    const { root, home, launches } = await project();
    await fire(root, home);
    await launchedCount(launches, 1);
    const old = new Date(Date.now() - 60_000);
    await utimes(join(home, "limit-hook.launching"), old, old);
    // When
    await fire(root, home);
    // Then
    expect(await launchedCount(launches, 2)).toBe(2);
  });

  it("given a debounce of 0, when the hook fires twice in a row, then each failure starts a run", async () => {
    // Given
    const { root, home, launches } = await project();
    // When
    await fire(root, home, { CCA_HOOK_DEBOUNCE_SECONDS: "0" });
    await fire(root, home, { CCA_HOOK_DEBOUNCE_SECONDS: "0" });
    // Then
    expect(await launchedCount(launches, 2)).toBe(2);
  });
});

async function recordedLines(file: string, expected: number): Promise<{ argv: string[]; stdin: string }[]> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    const lines = text.split("\n").filter((line) => line !== "");
    if (lines.length >= expected) return lines.map((line) => JSON.parse(line));
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return [];
}

/** Fires the hook with piped output, so a background job that kept the pipe open would delay the close. */
function fireTimed(root: string, home: string, extraEnv: Record<string, string>): Promise<number> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(shell, [join(root, "scripts", "on-limit-hook.sh")], {
      env: { PATH: process.env.PATH ?? "", CCA_HOME: home, CCA_NODE: process.execPath, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.on("error", reject);
    child.on("close", () => resolve(Date.now() - startedAt));
    child.stdin.end('{"session_id":"s1"}');
  });
}

describe.each(SHELLS)("limit hook under %s: it hands the event to cca wake record", (shellPath) => {
  beforeEach(() => {
    shell = shellPath;
  });

  it("given a StopFailure event, when the hook fires, then wake record gets the JSON on stdin and the pid of the hook's parent", async () => {
    // Given
    const { root, home, records } = await project();
    const event = '{"session_id":"abc-123","cwd":"/work/app","hook_event_name":"StopFailure"}';
    // When
    const code = await fire(root, home, {}, event);
    // Then
    expect(code).toBe(0);
    const [entry] = await recordedLines(records, 1);
    expect(entry?.argv).toEqual(["wake", "record", "--pid", String(process.pid)]);
    expect(entry?.stdin.trim()).toBe(event);
  });

  it("given nine sessions failing at once, when the hook fires nine times, then every session is recorded (no debounce) but only one auto run starts", async () => {
    // Given
    const { root, home, launches, records } = await project();
    // When
    const codes = await Promise.all(
      Array.from({ length: 9 }, (_, index) => fire(root, home, BURST_ENV, `{"session_id":"s${index}"}`)),
    );
    // Then
    expect(codes).toEqual(Array.from({ length: 9 }, () => 0));
    const recorded = await recordedLines(records, 9);
    expect(new Set(recorded.map((entry) => entry.stdin.trim())).size).toBe(9);
    expect(await launchedCount(launches, 1)).toBe(1);
  });

  it.each([
    ["an empty event", ""],
    ["invalid JSON", "{not json"],
    ["an event with no fields", "{}"],
    ["a JSON array", "[1,2,3]"],
    ["fields of the wrong type", '{"session_id":42,"cwd":{"a":1},"transcript_path":[]}'],
    ["a very large event", `{"session_id":"x","padding":"${"a".repeat(300_000)}"}`],
  ])(
    "given %s, when the hook fires, then it still exits 0 and the swap run still starts",
    async (_name, event) => {
      // Given
      const { root, home, launches } = await project();
      // When
      const code = await fire(root, home, {}, event);
      // Then
      expect(code).toBe(0);
      expect(await launchedCount(launches, 1)).toBe(1);
    },
  );

  it("given an empty event, when the hook fires, then wake record is not started at all", async () => {
    // Given
    const { root, home, launches, records } = await project();
    // When
    await fire(root, home, {}, "");
    await launchedCount(launches, 1);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Then
    expect(await readFile(records, "utf8").catch(() => "")).toBe("");
  });

  it("given a wake record that fails with an error, when the hook fires, then the hook exits 0 and the swap run still starts", async () => {
    // Given
    const { root, home, launches } = await project();
    // When
    const code = await fire(root, home, { FAKE_RECORD_FAILS: "1" });
    // Then
    expect(code).toBe(0);
    expect(await launchedCount(launches, 1)).toBe(1);
  });

  it("given a node that does not exist, when the hook fires, then it exits 0", async () => {
    // Given
    const { root, home } = await project();
    // When
    const code = await fire(root, home, { CCA_NODE: join(root, "no-such-node") });
    // Then
    expect(code).toBe(0);
  });

  it("given a wake record that takes 3 s, when the hook fires with its output piped, then the hook returns well before it ends", async () => {
    // Given
    const { root, home } = await project();
    // When
    const elapsedMs = await fireTimed(root, home, { FAKE_RECORD_DELAY_MS: "3000" });
    // Then
    expect(elapsedMs).toBeLessThan(2000);
  });
});
