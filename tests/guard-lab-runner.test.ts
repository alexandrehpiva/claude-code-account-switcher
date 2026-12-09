import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import type { ClaudeBinary } from "../src/guard/binaries.js";
import { LAB_SCRIPTS, ScriptLabRunner } from "../src/guard/lab-runner.js";

const run = promisify(execFile);
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() ?? "", { recursive: true, force: true });
});

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-runner-"));
  roots.push(root);
  return root;
}

const binary = (path: string): ClaudeBinary => ({ path, version: "9.9.9" }) as ClaudeBinary;

describe("guard: script lab runner", () => {
  it("given an installed layout (compiled lab only, no node_modules, no tsx), when it runs, then the three scripts run with plain node and pass", async () => {
    // Given
    const root = await tempRoot();
    const labDir = join(root, "dist", "guard", "lab");
    await mkdir(labDir, { recursive: true });
    for (const script of LAB_SCRIPTS) {
      const file = script.file.replace(/\.ts$/, ".js");
      await writeFile(join(labDir, file), `console.log(${JSON.stringify(script.verdict)});\n`);
    }
    const runner = new ScriptLabRunner({
      labDir,
      nodePath: process.execPath,
      baseEnv: { PATH: process.env.PATH },
    });
    // When
    const result = await runner.run(binary("claude"));
    // Then
    expect(result.steps.map((step) => step.ok)).toEqual([true, true, true]);
    expect(result.ok).toBe(true);
  });

  it("given a script that exits with a failing verdict, when it runs, then the lab fails and keeps the tail", async () => {
    const root = await tempRoot();
    const labDir = join(root, "lab");
    await mkdir(labDir, { recursive: true });
    for (const script of LAB_SCRIPTS) {
      const file = script.file.replace(/\.ts$/, ".js");
      await writeFile(join(labDir, file), `console.log("round 1 incoherent"); process.exitCode = 1;\n`);
    }
    const runner = new ScriptLabRunner({ labDir, nodePath: process.execPath, baseEnv: {} });
    const result = await runner.run(binary("claude"));
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.tail).toContain("round 1 incoherent");
  });

  it("given a script that never ends, when the timeout passes, then it is killed and reported", async () => {
    const root = await tempRoot();
    const labDir = join(root, "lab");
    await mkdir(labDir, { recursive: true });
    for (const script of LAB_SCRIPTS) {
      await writeFile(join(labDir, script.file.replace(/\.ts$/, ".js")), "setInterval(() => {}, 1000);\n");
    }
    const runner = new ScriptLabRunner({ labDir, nodePath: process.execPath, baseEnv: {}, timeoutMs: 200 });
    const result = await runner.run(binary("claude"));
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.tail).toContain("took too long");
  });

  it("given a node path that cannot be started, when it runs, then the step reports that the lab could not be run", async () => {
    const root = await tempRoot();
    const labDir = join(root, "lab");
    await mkdir(labDir, { recursive: true });
    for (const script of LAB_SCRIPTS) await writeFile(join(labDir, script.file.replace(/\.ts$/, ".js")), "");
    const runner = new ScriptLabRunner({ labDir, nodePath: join(root, "no-node"), baseEnv: {} });
    const result = await runner.run(binary("claude"));
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.tail).toContain("could not be run");
  });

  it("given a folder without compiled lab scripts, when it runs, then it fails saying the lab is not built", async () => {
    const root = await tempRoot();
    const runner = new ScriptLabRunner({
      labDir: join(root, "missing"),
      nodePath: process.execPath,
      baseEnv: {},
    });
    const result = await runner.run(binary("claude"));
    expect(result.ok).toBe(false);
    expect(result.steps[0]?.tail).toContain("pnpm build");
  });

  it("given the real build copied alone to a temp dir (the tarball layout), when the keychain-name lab runs with plain node, then it resolves every import and passes", async () => {
    // Given: compile into a temp dist, with only dist + package.json (type: module), as `npm i -g` lays it out
    const root = await tempRoot();
    const pkg = join(root, "pkg");
    await mkdir(pkg, { recursive: true });
    await run(join(process.cwd(), "node_modules", ".bin", "tsc"), [
      "-p",
      join(process.cwd(), "tsconfig.build.json"),
      "--outDir",
      join(pkg, "dist"),
    ]);
    await cp(join(process.cwd(), "package.json"), join(pkg, "package.json"));
    await cp(join(process.cwd(), "node_modules", "zod"), join(pkg, "node_modules", "zod"), {
      recursive: true,
      dereference: true,
    });
    expect(await readdir(join(pkg, "dist", "guard", "lab"))).toEqual(
      expect.arrayContaining(LAB_SCRIPTS.map((script) => script.file.replace(/\.ts$/, ".js"))),
    );
    const fake = join(root, "claude");
    const hash = `$(printf %s "$CLAUDE_CONFIG_DIR" | shasum -a 256 | cut -c1-8)`;
    await writeFile(
      fake,
      `#!/bin/sh\nsecurity find-generic-password -a "$USER" -w -s "Claude Code-credentials-${hash}"\nexit 1\n`,
    );
    await chmod(fake, 0o755);
    // When
    const { stdout } = await run(
      process.execPath,
      [join(pkg, "dist", "guard", "lab", "lab-keychain-name.js")],
      {
        cwd: pkg,
        env: { PATH: process.env.PATH ?? "", HOME: root, CCA_LAB_CLAUDE_BIN: fake },
      },
    );
    // Then
    expect(stdout).toContain("KEYCHAIN ITEM NAME: true");
  }, 60_000);
});
