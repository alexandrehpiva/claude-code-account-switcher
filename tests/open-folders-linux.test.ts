import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/auto/command-runner.js";
import { discoverOpenFolders } from "../src/auto/open-folders.js";

const forbidden: CommandRunner = {
  run: async () => {
    throw new Error("Linux discovery must not run ps or lsof");
  },
};

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

/** A fake /proc: one folder per pid with `comm` and a `cwd` link. */
async function fakeProc(processes: Record<string, { comm: string; cwd?: string }>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cca-proc-"));
  roots.push(root);
  for (const [pid, info] of Object.entries(processes)) {
    await mkdir(join(root, pid));
    await writeFile(join(root, pid, "comm"), `${info.comm}\n`);
    if (info.cwd !== undefined) await symlink(info.cwd, join(root, pid, "cwd"));
  }
  await mkdir(join(root, "self"));
  await writeFile(join(root, "meminfo"), "x");
  return root;
}

describe("open claude sessions on Linux (from /proc)", () => {
  it("given claude and other processes, when discovering, then only the claude working folders come back, without duplicates", async () => {
    // Given
    const proc = await fakeProc({
      "100": { comm: "bash", cwd: "/home/u/other" },
      "200": { comm: "claude", cwd: "/home/u/work-a" },
      "201": { comm: "claude", cwd: "/home/u/work-a" },
      "202": { comm: "claude", cwd: "/home/u/personal" },
    });
    // When
    const found = await discoverOpenFolders(forbidden, "linux", proc);
    // Then
    expect(found.unknown).toBe(false);
    expect([...found.folders].sort()).toEqual(["/home/u/personal", "/home/u/work-a"]);
  });

  it("given a claude process whose cwd cannot be read, when discovering, then it is skipped and the rest is still answered", async () => {
    // Given
    const proc = await fakeProc({
      "200": { comm: "claude" },
      "201": { comm: "claude", cwd: "/home/u/work-a" },
    });
    // When
    const found = await discoverOpenFolders(forbidden, "linux", proc);
    // Then
    expect(found).toEqual({ folders: ["/home/u/work-a"], unknown: false });
  });

  it("given no claude process, when discovering, then there are no folders and it is not unknown", async () => {
    // Given
    const proc = await fakeProc({ "100": { comm: "bash", cwd: "/x" } });
    // When / Then
    expect(await discoverOpenFolders(forbidden, "linux", proc)).toEqual({ folders: [], unknown: false });
  });

  it("given an unreadable /proc, when discovering, then it is unknown so no decision assumes there are no sessions", async () => {
    // When / Then
    expect(await discoverOpenFolders(forbidden, "linux", join(tmpdir(), "cca-no-such-proc"))).toEqual({
      folders: [],
      unknown: true,
    });
  });
});
