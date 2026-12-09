import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ZSH = "/bin/zsh";
const HOOK = join(import.meta.dirname, "..", "scripts", "on-limit-hook.sh");
const hasZsh = existsSync(ZSH);

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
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
  await writeFile(
    join(root, "dist", "cli", "main.js"),
    `require("node:fs").appendFileSync(${JSON.stringify(launches)}, process.argv.slice(2).join(" ") + "\\n");\n`,
  );
  return { root, home, launches };
}

function fire(root: string, home: string, extraEnv: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(ZSH, [join(root, "scripts", "on-limit-hook.sh")], {
      env: { PATH: process.env.PATH ?? "", CCA_HOME: home, CCA_NODE: process.execPath, ...extraEnv },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
    child.stdin.end('{"event":"StopFailure"}');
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

describe.skipIf(!hasZsh)("limit hook: one run per burst of failures", () => {
  it("given nine sessions failing at once, when the hook fires nine times, then one run is started with --limit-hit and every hook exits 0", async () => {
    // Given
    const { root, home, launches } = await project();
    // When
    const codes = await Promise.all(Array.from({ length: 9 }, () => fire(root, home)));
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
