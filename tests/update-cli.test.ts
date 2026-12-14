import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerUpdateCommands } from "../src/cli/update-commands.js";
import { ExecError, type ExecPort } from "../src/update/exec-port.js";
import { skillStatus } from "../src/update/skill-status.js";
import { MutableClock } from "./swap-helpers.js";
import { createRemote, git, release, ScriptedExec, tempDir } from "./update-support.js";

interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

async function runUpdate(home: string, exec: ExecPort, root: string, argv: string[]): Promise<Run> {
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerUpdateCommands(program, {
    env: { CCA_HOME: join(home, "state"), CCA_USER_HOME: home, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    clock: new MutableClock(new Date("2026-12-14T12:00:00.000Z")),
    exec,
    root,
  });
  await program.parseAsync(["update", ...argv], { from: "user" });
  return result;
}

/** A package folder whose version is `version`, and a fake `git ls-remote` that lists `tags`. */
async function fakeInstall(version: string, tags: string[] | "offline") {
  const home = await tempDir();
  const root = await tempDir();
  await writeFile(join(root, "package.json"), JSON.stringify({ version }));
  const exec: ExecPort = {
    async run(_command, args) {
      if (args.includes("get-url") || args.includes("rev-parse") || args.includes("status")) {
        throw new ExecError("git failed", 128);
      }
      if (tags === "offline") throw new ExecError("git failed", 128);
      return tags.map((tag) => `0000000000000000000000000000000000000000\trefs/tags/${tag}`).join("\n");
    },
  };
  return { home, root, exec };
}

describe("cca update check", () => {
  it("given a newer release, when checked, then it says so in one line and why it cannot apply a non-git install", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", ["v0.4.0", "v0.5.0"]);

    // When
    const run = await runUpdate(home, exec, root, ["check"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out[0]).toContain("A newer cca is available: 0.5.0 (installed 0.4.0)");
    expect(run.out.join("\n")).toContain("not a git checkout");
  });

  it("given --json, when checked, then one object has the status, versions, cache facts and whether it can apply", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", ["v0.5.0"]);

    // When
    const run = await runUpdate(home, exec, root, ["check", "--json"]);

    // Then
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({
      version: 1,
      status: "update-available",
      installed: "0.4.0",
      latest: "0.5.0",
      latestTag: "v0.5.0",
      source: "network",
      canApply: false,
      blockers: ["not-a-git-checkout"],
      skill: { kind: "missing" },
    });
  });

  it("given no network, when checked, then it exits 0 and says it could not tell, without an error", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", "offline");

    // When
    const run = await runUpdate(home, exec, root, ["check"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out[0]).toContain("Could not tell whether cca 0.4.0 is up to date");
  });

  it("given the same version, when checked, then it says up to date", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.5.0", ["v0.5.0"]);

    // When / Then
    expect((await runUpdate(home, exec, root, ["check"])).out[0]).toBe("cca 0.5.0 is up to date.");
  });

  it("given a corrupt update.json, when checked, then the problem is said and the file is not touched", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", ["v0.5.0"]);
    await mkdir(join(home, "state"), { recursive: true });
    await writeFile(join(home, "state", "update.json"), "{broken");

    // When
    const run = await runUpdate(home, exec, root, ["check"]);

    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join(" ")).toContain("update.json is not valid JSON");
    expect(await readFile(join(home, "state", "update.json"), "utf8")).toBe("{broken");
  });
});

describe("cca update config", () => {
  it("given a fork address and an interval, when set, then check looks at the fork and the settings persist", async () => {
    // Given
    const { home, root } = await fakeInstall("0.4.0", []);
    const asked: string[] = [];
    const exec: ExecPort = {
      async run(_command, args) {
        if (args.includes("ls-remote")) asked.push(args.at(-1) ?? "");
        return "0000000000000000000000000000000000000000\trefs/tags/v0.4.1\n";
      },
    };

    // When
    const set = await runUpdate(home, exec, root, [
      "config",
      "--repository",
      "https://example.com/fork/cca.git",
      "--interval-hours",
      "6",
    ]);
    const check = await runUpdate(home, exec, root, ["check"]);
    const shown = await runUpdate(home, exec, root, ["config"]);

    // Then
    expect(set.out.join("\n")).toContain("at most once every 6 h");
    expect(asked).toEqual(["https://example.com/fork/cca.git"]);
    expect(check.out[0]).toContain("0.4.1");
    expect(shown.out.join("\n")).toContain("Repository: https://example.com/fork/cca.git");
  });

  it("given an unsafe address, when set, then it is refused and nothing is written", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", []);

    // When
    const run = await runUpdate(home, exec, root, ["config", "--repository", "ext::sh -c touch /tmp/x"]);

    // Then
    expect(run.exitCode).toBe(1);
    await expect(readFile(join(home, "state", "update.json"), "utf8")).rejects.toThrow();
  });

  it("given checks turned off, when checked, then it is quiet; --force still asks", async () => {
    // Given
    const { home, root, exec } = await fakeInstall("0.4.0", ["v0.5.0"]);
    await runUpdate(home, exec, root, ["config", "--disable"]);

    // When
    const quiet = await runUpdate(home, exec, root, ["check"]);
    const forced = await runUpdate(home, exec, root, ["check", "--force"]);

    // Then
    expect(quiet.out[0]).toContain("turned off");
    expect(forced.out[0]).toContain("0.5.0");
  });
});

describe("cca update apply", () => {
  it("given a clean git checkout and a newer release, when applied, then it updates and exits 0", async () => {
    // Given
    const { work, install, bare } = await createRemote();
    await release(work, "0.2.0");
    const home = await tempDir();
    const exec = new ScriptedExec();
    exec.onBuild = async (cwd) => writeFile(join(cwd, "dist", "cli", "main.js"), "// new\n");

    // When
    const run = await runUpdate(home, exec, install, ["apply"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("Updated to v0.2.0");
    expect(JSON.parse(await readFile(join(install, "package.json"), "utf8")).version).toBe("0.2.0");
    expect(await git(install, "remote", "get-url", "origin")).toBe(bare);
  });

  it("given local changes, when applied, then it exits 1 and says why", async () => {
    // Given
    const { work, install } = await createRemote();
    await release(work, "0.2.0");
    await writeFile(join(install, "package.json"), '{"version":"0.1.0","mine":1}\n');
    const home = await tempDir();

    // When
    const run = await runUpdate(home, new ScriptedExec(), install, ["apply"]);

    // Then
    expect(run.exitCode).toBe(1);
    expect(run.out.join("\n")).toContain("local changes");
    expect(await readFile(join(install, "package.json"), "utf8")).toContain('"mine":1');
  });

  it("given nothing newer, when applied, then it only reports", async () => {
    // Given
    const { install } = await createRemote();
    const home = await tempDir();

    // When
    const run = await runUpdate(home, new ScriptedExec(), install, ["apply"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out[0]).toContain("up to date");
  });

  it("given --dry-run, when applied, then it prints the plan as JSON and changes nothing", async () => {
    // Given
    const { work, install } = await createRemote();
    await release(work, "0.2.0");
    const before = await git(install, "rev-parse", "HEAD");
    const home = await tempDir();
    const exec = new ScriptedExec();

    // When
    const run = await runUpdate(home, exec, install, ["apply", "--dry-run", "--json"]);

    // Then
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ status: "dry-run", tag: "v0.2.0" });
    expect(await git(install, "rev-parse", "HEAD")).toBe(before);
    expect(exec.pnpmCalls).toEqual([]);
  });
});

describe("how the skill is installed", () => {
  it("given a link to the checkout's skill, when inspected, then it is current by construction", async () => {
    // Given
    const home = await tempDir();
    const root = await tempDir();
    await mkdir(join(root, "skills", "claude-accounts"), { recursive: true });
    await mkdir(join(home, ".claude", "skills"), { recursive: true });
    await symlink(
      join(root, "skills", "claude-accounts"),
      join(home, ".claude", "skills", "claude-accounts"),
    );

    // When / Then
    expect(await skillStatus(home, root)).toMatchObject({ kind: "symlink", current: true });
  });

  it("given an older copy, when inspected, then it is flagged as not current; a matching copy is current", async () => {
    // Given
    const home = await tempDir();
    const root = await tempDir();
    await mkdir(join(root, "skills", "claude-accounts"), { recursive: true });
    await writeFile(join(root, "skills", "claude-accounts", "SKILL.md"), "new\n");
    const installed = join(home, ".claude", "skills", "claude-accounts");
    await mkdir(installed, { recursive: true });
    await writeFile(join(installed, "SKILL.md"), "old\n");

    // When
    const stale = await skillStatus(home, root);
    await writeFile(join(installed, "SKILL.md"), "new\n");
    const fresh = await skillStatus(home, root);

    // Then
    expect(stale).toMatchObject({ kind: "copy", current: false });
    expect(fresh).toMatchObject({ kind: "copy", current: true });
  });
});
