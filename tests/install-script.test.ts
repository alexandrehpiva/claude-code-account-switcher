import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createRemote, git, tempDir } from "./update-support.js";

const run = promisify(execFile);
const SCRIPT = join(process.cwd(), "scripts", "install.sh");
const SYSTEM_PATH = process.env.PATH ?? "/usr/bin:/bin";

interface Result {
  code: number;
  out: string;
}

/** Runs the installer with a temporary HOME, a fake pnpm that writes the build, and optional stubs ahead of the PATH. */
async function install(env: Record<string, string>, args: string[] = [], stubs: Record<string, string> = {}) {
  const home = await tempDir("cca-home-");
  const stubDir = await tempDir("cca-stubs-");
  const pnpm = join(stubDir, "fake-pnpm");
  await writeFile(
    pnpm,
    '#!/bin/sh\nif [ "$1" = build ]; then mkdir -p dist/cli && printf "#!/usr/bin/env node\\n" > dist/cli/main.js && chmod +x dist/cli/main.js; fi\n',
  );
  await chmod(pnpm, 0o755);
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(stubDir, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(stubDir, name), 0o755);
  }
  const base = {
    HOME: home,
    PATH: `${stubDir}:${SYSTEM_PATH}`,
    CCA_PNPM: pnpm,
    CCA_PLATFORM: "wsl2",
    ...env,
  };
  const attempt = async (): Promise<Result> => {
    try {
      const { stdout, stderr } = await run("sh", [SCRIPT, ...args], { env: base, cwd: home });
      return { code: 0, out: stdout + stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return { code: failure.code ?? 1, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
    }
  };
  return { home, attempt };
}

describe("scripts/install.sh on a clean machine", () => {
  it("given a clean home, when it runs, then it clones, builds, links cca and links the skill, touching nothing else", async () => {
    // Given
    const { bare, work } = await createRemote();
    await mkdir(join(work, "skills", "claude-accounts"), { recursive: true });
    await writeFile(join(work, "skills", "claude-accounts", "SKILL.md"), "skill\n");
    await git(work, "add", "-A");
    await git(work, "commit", "-m", "feat: skill");
    await git(work, "push", "origin", "main");
    const target = await tempDir("cca-target-");
    const { home, attempt } = await install({ CCA_REPO_URL: bare, CCA_INSTALL_DIR: join(target, "src") });

    // When
    const result = await attempt();

    // Then
    expect(result.code, result.out).toBe(0);
    const bin = join(home, ".local", "bin", "cca");
    expect(await readlink(bin)).toBe(join(target, "src", "dist", "cli", "main.js"));
    expect((await lstat(join(home, ".claude", "skills", "claude-accounts"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(home, ".claude", "skills", "claude-accounts", "SKILL.md"), "utf8")).toBe(
      "skill\n",
    );
    expect(result.out).toContain("claude mcp add cca -s user -- cca mcp");
    await expect(lstat(join(home, ".claude.json"))).rejects.toThrow();
    await expect(lstat(join(home, ".claude-accounts"))).rejects.toThrow();
  });

  it("given it already ran, when it runs again, then it succeeds without cloning again", async () => {
    // Given
    const { bare } = await createRemote();
    const target = await tempDir("cca-target-");
    const { attempt } = await install({ CCA_REPO_URL: bare, CCA_INSTALL_DIR: join(target, "src") });
    await attempt();

    // When
    const again = await attempt();

    // Then
    expect(again.code, again.out).toBe(0);
    expect(again.out).toContain("Already cloned");
  });

  it("given --no-skill, when it runs, then the skill is not linked", async () => {
    // Given
    const { bare } = await createRemote();
    const target = await tempDir("cca-target-");
    const { home, attempt } = await install({ CCA_REPO_URL: bare, CCA_INSTALL_DIR: join(target, "src") }, [
      "--no-skill",
    ]);

    // When
    const result = await attempt();

    // Then
    expect(result.code, result.out).toBe(0);
    await expect(lstat(join(home, ".claude", "skills"))).rejects.toThrow();
  });

  it("given a skill folder that is a copy, when it runs, then the copy is left alone", async () => {
    // Given
    const { bare } = await createRemote();
    const target = await tempDir("cca-target-");
    const skills = await tempDir("cca-skills-");
    await mkdir(join(skills, "claude-accounts"));
    await writeFile(join(skills, "claude-accounts", "SKILL.md"), "mine\n");
    const { attempt } = await install({
      CCA_REPO_URL: bare,
      CCA_INSTALL_DIR: join(target, "src"),
      CCA_SKILLS_DIR: skills,
    });

    // When
    const result = await attempt();

    // Then
    expect(result.code, result.out).toBe(0);
    expect(result.out).toContain("is a copy, not a link");
    expect(await readFile(join(skills, "claude-accounts", "SKILL.md"), "utf8")).toBe("mine\n");
  });

  it("given an install folder that is not a checkout, when it runs, then it refuses and leaves it", async () => {
    // Given
    const { bare } = await createRemote();
    const target = await tempDir("cca-target-");
    await writeFile(join(target, "keep.txt"), "mine\n");
    const { attempt } = await install({ CCA_REPO_URL: bare, CCA_INSTALL_DIR: target });

    // When
    const result = await attempt();

    // Then
    expect(result.code).toBe(1);
    expect(result.out).toContain("not a git checkout");
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("mine\n");
  });
});

describe("scripts/install.sh refusals", () => {
  it("given another operating system, when it runs, then it says only macOS and WSL2 are supported", async () => {
    // Given
    const { attempt } = await install({ CCA_PLATFORM: "" }, [], { uname: "echo FreeBSD" });

    // When
    const result = await attempt();

    // Then
    expect(result.code).toBe(1);
    expect(result.out).toContain("only macOS and WSL2 are supported");
  });

  it("given a Node older than 24, when it runs, then it refuses before cloning anything", async () => {
    // Given
    const target = await tempDir("cca-target-");
    const { attempt } = await install({ CCA_INSTALL_DIR: join(target, "src") }, [], { node: "echo 20" });

    // When
    const result = await attempt();

    // Then
    expect(result.code).toBe(1);
    expect(result.out).toContain("Node.js 24 or newer is needed (found 20)");
    await expect(lstat(join(target, "src"))).rejects.toThrow();
  });

  it("given an unknown option, when it runs, then it refuses", async () => {
    // Given
    const { attempt } = await install({}, ["--bogus"]);

    // When
    const result = await attempt();

    // Then
    expect(result.code).toBe(2);
  });
});
