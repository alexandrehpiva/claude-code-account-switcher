import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DetachedClaudeLauncher } from "../src/wake/detached-launcher.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

/** A fake `claude` (a node script) that records how it was started, then optionally hangs. */
async function fakeClaude(hang = false) {
  const root = await mkdtemp(join(tmpdir(), "cca-launcher-"));
  roots.push(root);
  const folder = join(root, "project");
  await mkdir(folder);
  const record = join(root, "record.json");
  const script = join(root, "claude");
  await writeFile(
    script,
    `#!${process.execPath}
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  configDir: process.env.CLAUDE_CONFIG_DIR ?? null,
  marker: process.env.WAKE_TEST_MARKER ?? null,
  pid: process.pid,
}));
console.log("SECRET-OUTPUT-THAT-MUST-NOT-BE-PRINTED");
${hang ? "setInterval(() => {}, 1000);" : ""}
`,
  );
  await chmod(script, 0o755);
  return { root, folder, record, script };
}

async function waitForFile(file: string): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text !== "") return JSON.parse(text);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the fake claude never ran");
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("detached launcher", () => {
  it("given a session, when it is resumed, then claude runs in its folder with --resume, -p and the prompt as separate arguments", async () => {
    // Given
    const fake = await fakeClaude();
    const launcher = new DetachedClaudeLauncher({ claudeCommand: fake.script });
    // When
    await launcher.resume({ sessionId: "abc-123", cwd: fake.folder, prompt: "continue; echo $HOME `id`" });
    // Then
    const seen = await waitForFile(fake.record);
    expect(seen.argv).toEqual(["--resume", "abc-123", "-p", "continue; echo $HOME `id`"]);
    expect(await realpath(String(seen.cwd))).toBe(await realpath(fake.folder));
  });

  it("given CLAUDE_CONFIG_DIR in the environment, when it is resumed, then the variable is removed and the rest of the environment is inherited", async () => {
    // Given
    const fake = await fakeClaude();
    const launcher = new DetachedClaudeLauncher({
      claudeCommand: fake.script,
      env: { ...process.env, CLAUDE_CONFIG_DIR: "/some/account/folder", WAKE_TEST_MARKER: "inherited" },
    });
    // When
    await launcher.resume({ sessionId: "abc", cwd: fake.folder, prompt: "continue" });
    // Then
    const seen = await waitForFile(fake.record);
    expect(seen.configDir).toBeNull();
    expect(seen.marker).toBe("inherited");
  });

  it("given a folder that does not exist, when it is resumed, then the launch is rejected", async () => {
    // Given
    const fake = await fakeClaude();
    const launcher = new DetachedClaudeLauncher({ claudeCommand: fake.script });
    // When / Then
    await expect(
      launcher.resume({ sessionId: "abc", cwd: join(fake.root, "gone"), prompt: "continue" }),
    ).rejects.toThrow();
  });

  it("given a claude that hangs, when the timeout passes, then it is killed", async () => {
    // Given
    const fake = await fakeClaude(true);
    const launcher = new DetachedClaudeLauncher({ claudeCommand: fake.script, timeoutMs: 4000 });
    // When
    await launcher.resume({ sessionId: "abc", cwd: fake.folder, prompt: "continue" });
    const seen = await waitForFile(fake.record);
    const pid = Number(seen.pid);
    expect(isAlive(pid)).toBe(true);
    // Then
    let gone = false;
    for (let attempt = 0; attempt < 150 && !gone; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      gone = !isAlive(pid);
    }
    expect(gone).toBe(true);
  });
});
