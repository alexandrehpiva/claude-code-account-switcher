import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ApplyStatus, applyUpdate, Blocker, inspectInstall } from "../src/update/apply.js";
import { createRemote, git, release, ScriptedExec } from "./update-support.js";

async function setup() {
  const remote = await createRemote();
  const exec = new ScriptedExec();
  // A real build writes the entry point; the scripted one writes a marker so the new build is recognisable.
  exec.onBuild = async (cwd) => writeFile(join(cwd, "dist", "cli", "main.js"), "// new build\n");
  const apply = (dryRun = false, tag = "v0.2.0") =>
    applyUpdate({ exec, root: remote.install, repository: remote.bare, tag, dryRun });
  return { ...remote, exec, apply };
}

const builtEntry = (install: string) => readFile(join(install, "dist", "cli", "main.js"), "utf8");
const versionOf = async (install: string) =>
  JSON.parse(await readFile(join(install, "package.json"), "utf8")).version;

describe("applying an update to a clean checkout", () => {
  it("given a newer release, when applied, then it fast-forwards, installs from the lockfile, builds and keeps the branch", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    const tip = await release(work, "0.2.0");

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Updated);
    expect(await git(install, "rev-parse", "HEAD")).toBe(tip);
    expect(await git(install, "symbolic-ref", "--short", "HEAD")).toBe("main");
    expect(await versionOf(install)).toBe("0.2.0");
    expect(exec.pnpmCalls).toEqual(["install --frozen-lockfile", "build"]);
    expect(await builtEntry(install)).toBe("// new build\n");
    await expect(stat(join(install, "dist.cca-previous"))).rejects.toThrow();
  });

  it("given a dry run, when applied, then nothing moves and nothing runs", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    const before = await git(install, "rev-parse", "HEAD");

    // When
    const result = await apply(true);

    // Then
    expect(result.status).toBe(ApplyStatus.DryRun);
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    expect(exec.pnpmCalls).toEqual([]);
  });

  it("given the checkout is already on the tag, when applied, then it says so and changes nothing", async () => {
    // Given
    const { exec, apply } = await setup();

    // When
    const result = await apply(false, "v0.1.0");

    // Then
    expect(result.status).toBe(ApplyStatus.AlreadyCurrent);
    expect(exec.pnpmCalls).toEqual([]);
  });

  it("given the release commits are unreleased work on the default branch, when applied to the tag, then it stops at the tag", async () => {
    // Given: v0.2.0, then one more commit on main that is not released
    const { work, install, apply } = await setup();
    const released = await release(work, "0.2.0");
    await writeFile(join(work, "extra.txt"), "unreleased\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-m", "feat: unreleased");
    await git(work, "push", "origin", "main");

    // When
    await apply();

    // Then
    expect(await git(install, "rev-parse", "HEAD")).toBe(released);
  });
});

describe("what it refuses before touching anything", () => {
  it("given local changes to a tracked file, when applied, then it refuses and the change is intact", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    await writeFile(join(install, "package.json"), '{"name":"fixture","version":"0.1.0","local":true}\n');
    const before = await git(install, "rev-parse", "HEAD");

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Refused);
    expect(result.blockers).toContain(Blocker.DirtyTree);
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(join(install, "package.json"), "utf8")).toContain('"local":true');
    expect(exec.pnpmCalls).toEqual([]);
  });

  it("given an untracked file that is not ignored, when applied, then it refuses (nothing local is ever discarded)", async () => {
    // Given
    const { work, install, apply } = await setup();
    await release(work, "0.2.0");
    await writeFile(join(install, "notes.txt"), "mine\n");

    // When
    const result = await apply();

    // Then
    expect(result.blockers).toContain(Blocker.DirtyTree);
    expect(await readFile(join(install, "notes.txt"), "utf8")).toBe("mine\n");
  });

  it("given a checkout on another branch, when applied, then it refuses", async () => {
    // Given
    const { work, install, apply } = await setup();
    await release(work, "0.2.0");
    await git(install, "checkout", "-b", "my-topic");

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Refused);
    expect(result.blockers).toContain(Blocker.NotOnDefaultBranch);
    expect(await git(install, "symbolic-ref", "--short", "HEAD")).toBe("my-topic");
  });

  it("given a detached HEAD, when applied, then it refuses", async () => {
    // Given
    const { install, work, apply } = await setup();
    await release(work, "0.2.0");
    await git(install, "checkout", "--detach");

    // When / Then
    expect((await apply()).blockers).toContain(Blocker.DetachedHead);
  });

  it("given a local commit that is not in the release, when applied, then it refuses and the commit stays", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    await writeFile(join(install, "mine.txt"), "local work\n");
    await git(install, "add", "-A");
    await git(install, "commit", "-m", "feat: my change");
    const mine = await git(install, "rev-parse", "HEAD");

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Refused);
    expect(result.messages.join(" ")).toContain("not a fast-forward");
    expect(await git(install, "rev-parse", "HEAD")).toBe(mine);
    expect(exec.pnpmCalls).toEqual([]);
  });

  it("given a folder that is not a git checkout, when applied, then it refuses", async () => {
    // Given
    const { exec, bare } = await setup();
    const { tempDir } = await import("./update-support.js");
    const plain = await tempDir();

    // When
    const result = await applyUpdate({ exec, root: plain, repository: bare, tag: "v0.2.0", dryRun: false });

    // Then
    expect(result.blockers).toEqual([Blocker.NotGitCheckout]);
  });

  it("given an origin that is not the repository being checked, when applied, then it refuses", async () => {
    // Given
    const { install, exec } = await setup();

    // When
    const result = await applyUpdate({
      exec,
      root: install,
      repository: "https://example.com/other.git",
      tag: "v0.2.0",
      dryRun: false,
    });

    // Then
    expect(result.blockers).toContain(Blocker.RepositoryMismatch);
  });

  it("given a tag that does not exist, when applied, then it refuses", async () => {
    // Given
    const { apply } = await setup();

    // When
    const result = await apply(false, "v9.9.9");

    // Then
    expect(result.status).toBe(ApplyStatus.Refused);
  });

  it("given something that is not a release tag, when applied, then it refuses without running git", async () => {
    // Given
    const { apply } = await setup();

    // When / Then
    expect((await apply(false, "main")).status).toBe(ApplyStatus.Refused);
  });
});

describe("when the build fails", () => {
  it("given a failing build, when applied, then the previous revision and the previous dist are back", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    const before = await git(install, "rev-parse", "HEAD");
    exec.failing = ["build"];

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Restored);
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    expect(await versionOf(install)).toBe("0.1.0");
    expect(await builtEntry(install)).toBe("// old build\n");
    await expect(stat(join(install, "dist.cca-previous"))).rejects.toThrow();
    expect(exec.pnpmCalls).toEqual(["install --frozen-lockfile", "build", "install --frozen-lockfile"]);
  });

  it("given a failing install, when applied, then it is restored the same way and the build never ran", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    const before = await git(install, "rev-parse", "HEAD");
    exec.failing = ["install"];

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Restored);
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    expect(exec.pnpmCalls).not.toContain("build");
  });

  it("given a build that leaves partial output and no dist existed, when it fails, then no partial dist is left", async () => {
    // Given
    const { work, install, exec, apply } = await setup();
    await release(work, "0.2.0");
    const { rm } = await import("node:fs/promises");
    await rm(join(install, "dist"), { recursive: true });
    exec.onBuild = async (cwd) => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(cwd, "dist"), { recursive: true });
      await writeFile(join(cwd, "dist", "partial.js"), "half\n");
      throw new Error("tsc failed");
    };

    // When
    const result = await apply();

    // Then
    expect(result.status).toBe(ApplyStatus.Restored);
    await expect(stat(join(install, "dist"))).rejects.toThrow();
  });
});

describe("inspecting an install", () => {
  it("given a clean checkout on the default branch, when inspected, then there is no blocker", async () => {
    // Given
    const { install, bare } = await setup();

    // When
    const inspection = await inspectInstall(new ScriptedExec(), install, bare);

    // Then
    expect(inspection).toMatchObject({ blockers: [], branch: "main", defaultBranch: "main" });
  });
});
