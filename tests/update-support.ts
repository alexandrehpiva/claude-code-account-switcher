// Shared support for the update tests: real `git` on temporary repositories, a scripted `pnpm`.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { ExecError, type ExecOptions, type ExecPort, realExecPort } from "../src/update/exec-port.js";

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() ?? "", { recursive: true, force: true });
});

export async function tempDir(prefix = "cca-update-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

export async function git(cwd: string, ...args: string[]): Promise<string> {
  return (
    await realExecPort.run(
      "git",
      ["-C", cwd, "-c", "user.name=Tester", "-c", "user.email=tester@example.com", ...args],
      {
        timeoutMs: 30_000,
      },
    )
  ).trim();
}

/** Runs `git` for real and `pnpm` through a script; every `pnpm` call is recorded. */
export class ScriptedExec implements ExecPort {
  readonly pnpmCalls: string[] = [];
  /** Which `pnpm` invocation fails ("install" or "build"), once per name in the list. */
  failing: string[] = [];
  /** Runs when `pnpm build` succeeds, to produce the build. */
  onBuild: (cwd: string) => Promise<void> = async () => undefined;

  async run(command: string, args: readonly string[], options: ExecOptions): Promise<string> {
    if (command !== "pnpm") return realExecPort.run(command, args, options);
    const name = args[0] ?? "";
    this.pnpmCalls.push(args.join(" "));
    const failure = this.failing.indexOf(name);
    if (failure >= 0) {
      this.failing.splice(failure, 1);
      throw new ExecError("pnpm failed", 1);
    }
    if (name === "build" && options.cwd !== undefined) await this.onBuild(options.cwd);
    return "";
  }
}

export interface Remote {
  readonly bare: string;
  readonly work: string;
  readonly install: string;
}

/**
 * A bare "public repository" with release `v0.1.0` (package version 0.1.0), a working clone to author releases, and an
 * install clone on `main` with a fake build in `dist`.
 */
export async function createRemote(): Promise<Remote> {
  const root = await tempDir();
  const bare = join(root, "origin.git");
  const work = join(root, "work");
  const install = join(root, "install");
  await mkdir(bare);
  await git(bare, "init", "--bare", "-b", "main");
  await mkdir(work);
  await git(work, "init", "-b", "main");
  await git(work, "remote", "add", "origin", bare);
  await release(work, "0.1.0");
  await realExecPort.run("git", ["clone", bare, install], { timeoutMs: 30_000 });
  await mkdir(join(install, "dist", "cli"), { recursive: true });
  await writeFile(join(install, "dist", "cli", "main.js"), "// old build\n");
  await writeFile(join(install, ".gitignore"), "dist/\nnode_modules/\n");
  await git(install, "add", ".gitignore");
  await git(install, "commit", "-m", "chore: ignore build output");
  await git(install, "reset", "--hard", "origin/main");
  await writeFile(join(install, ".git", "info", "exclude"), "dist/\nnode_modules/\n");
  return { bare, work, install };
}

/** Commits a package.json with `version`, tags it `v<version>` and pushes both. */
export async function release(work: string, version: string): Promise<string> {
  await writeFile(join(work, "package.json"), `${JSON.stringify({ name: "fixture", version })}\n`);
  await git(work, "add", "-A");
  await git(work, "commit", "-m", `release: ${version}`);
  await git(work, "tag", `v${version}`);
  await git(work, "push", "origin", "main", "--tags");
  return git(work, "rev-parse", "HEAD");
}
