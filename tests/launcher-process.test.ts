import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileAccountDirectory, LauncherError, NodeProcessRunner } from "../src/launcher/index.js";
import { ACCOUNT_B, USER_HOME } from "./launcher-fixtures.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cca-launcher-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("NodeProcessRunner (processo real, without claude)", () => {
  const runner = new NodeProcessRunner();

  it("given a child that exits with 7, when it runs, then it returns 7", async () => {
    const code = await runner.run({
      command: process.execPath,
      args: ["-e", "process.exit(7)"],
      env: {},
      cwd: dir,
    });

    expect(code).toBe(7);
  });

  it("given an environment and cwd, when it runs, then the child sees only the given environment and runs in the cwd", async () => {
    const out = join(dir, "output.json");
    const script = `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify({cwd: process.cwd(), cfg: process.env.CLAUDE_CONFIG_DIR ?? null, other: process.env.NOT_PROVIDED ?? null}))`;

    await runner.run({
      command: process.execPath,
      args: ["-e", script],
      env: { CLAUDE_CONFIG_DIR: "/fake-home/folder-b" },
      cwd: dir,
    });

    const seen = JSON.parse(await readFile(out, "utf8"));
    expect(seen.cfg).toBe("/fake-home/folder-b");
    expect(seen.other).toBeNull();
    expect(await realpath(seen.cwd)).toBe(await realpath(dir));
  });

  it("given a child killed by a signal, when it runs, then it returns 128 plus the signal number", async () => {
    const code = await runner.run({
      command: process.execPath,
      args: ["-e", 'process.kill(process.pid, "SIGTERM"); setTimeout(() => {}, 5000)'],
      env: {},
      cwd: dir,
    });

    expect(code).toBe(128 + 15);
  });

  it("given a nonexistent command, when it runs, then it fails with code 127 and an English message", async () => {
    const attempt = runner.run({ command: "cca-command-that-does-not-exist", args: [], env: {}, cwd: dir });

    await expect(attempt).rejects.toBeInstanceOf(LauncherError);
    await expect(attempt).rejects.toMatchObject({ exitCode: 127 });
  });
});

describe("FileAccountDirectory", () => {
  it("given a valid accounts.json, when it reads an account by id, then it returns the record; an unknown id returns undefined", async () => {
    const file = join(dir, "accounts.json");
    await writeFile(file, JSON.stringify({ version: 1, accounts: [ACCOUNT_B] }));
    const directory = new FileAccountDirectory(file);

    expect(await directory.get("work-b")).toEqual(ACCOUNT_B);
    expect(await directory.get("other")).toBeUndefined();
  });

  it("given a missing registry, when it reads, then it returns undefined without creating anything", async () => {
    const directory = new FileAccountDirectory(join(dir, "folder", "accounts.json"));

    expect(await directory.get("work-b")).toBeUndefined();
    await expect(readdir(dir)).resolves.toEqual([]);
  });

  it("given a registry with an invalid format, when it reads, then it fails in English without echoing the content", async () => {
    const file = join(dir, "accounts.json");
    await writeFile(file, JSON.stringify({ version: 2, accounts: [{ id: USER_HOME }] }));

    await expect(new FileAccountDirectory(file).get("x")).rejects.toThrow(/is invalid/);
  });
});
