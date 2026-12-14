import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { CommandError, type CommandRunner } from "../src/auto/command-runner.js";
import { type GuardCliDeps, registerGuardCommands } from "../src/cli/guard-commands.js";
import { discoverBinaries, parseClaudeVersionOutput, parseExtensionFolder } from "../src/guard/binaries.js";
import { BinarySource, STATIC_MARKS, type StaticMark } from "../src/guard/constants.js";
import { guardStateSchema } from "../src/guard/guard-state.js";
import { buildHealPrompt, type DetachedLauncher, readSkillText } from "../src/guard/heal.js";
import type { LabResult, LabRunner } from "../src/guard/lab-runner.js";
import { scanBinaryForMarks } from "../src/guard/mark-scanner.js";
import type { AccountChooser } from "../src/launcher/ports.js";
import type { RouterProbe } from "../src/router/router-probe.js";
import { RouterSettings } from "../src/router/router-settings.js";
import { SourceKind } from "../src/swap/constants.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const WA_PATH = "/fake/bin/wa";
const PATH_CLAUDE = "/fake/bin/claude";
const PATH_VERSION = "2.1.332";
const EXT_VERSION = "2.1.337";

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

class FakeCommands implements CommandRunner {
  readonly calls: Call[] = [];
  pathVersionOutput = `${PATH_VERSION} (Claude Code)`;
  failGit = false;
  /** `systemctl --user` does not answer (WSL without systemd). */
  failSystemctl = false;
  /** One `systemctl --user` verb is refused while the manager answers. */
  failSystemctlVerb: string | null = null;
  /** The notify call of `wa` fails (status keeps answering). */
  failNotify = false;
  /** `wa status --json` answer. */
  waStatus = '{"state":"connected"}';
  /** A custom notification program (`my-notifier`) fails. */
  failCustom = false;

  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === PATH_CLAUDE) return this.pathVersionOutput;
    if (command === "git" && this.failGit) throw new CommandError("failed", "");
    if (command === "systemctl" && this.failSystemctl) throw new CommandError("failed", "");
    if (command === "systemctl" && args[1] === this.failSystemctlVerb) throw new CommandError("failed", "");
    if (command === WA_PATH && args[0] === "--version") return "wa 1.0.0";
    if (command === WA_PATH && args[0] === "status") return this.waStatus;
    if (command === WA_PATH && args[0] === "notify" && args[1] === "--help")
      return "Usage: wa notify --source <label>";
    if (command === WA_PATH && this.failNotify) throw new CommandError("failed", "");
    if (command === "my-notifier" && this.failCustom) throw new CommandError("failed", "");
    return "";
  }

  get messages(): string[] {
    return this.calls
      .filter((call) => call.command === WA_PATH && call.args[0] === "notify" && call.args[1] !== "--help")
      .map((call) => call.input ?? "");
  }

  of(command: string): Call[] {
    return this.calls.filter((call) => call.command === command);
  }
}

class FakeLab implements LabRunner {
  readonly seen: string[] = [];
  ok = true;
  async run(binary: { version: string }): Promise<LabResult> {
    this.seen.push(binary.version);
    return this.ok
      ? { ok: true, steps: [{ script: "lab-auth-status.js", ok: true, tail: "ALL COHERENT: true" }] }
      : {
          ok: false,
          steps: [
            { script: "lab-auth-status.js", ok: false, tail: "round 1 -> b: committed; coherent=false" },
          ],
        };
  }
}

class FakeChooser implements AccountChooser {
  available = true;
  calls = 0;
  async choose() {
    this.calls += 1;
    return {
      accountId: this.available ? "account-with-headroom" : null,
      ranking: [],
      excluded: this.available ? [] : [{ accountId: "account-a", reason: "usage limit" }],
    };
  }
}

class FakeLauncher implements DetachedLauncher {
  readonly launched: { command: string; args: readonly string[]; cwd: string; logFile: string }[] = [];
  async launch(request: { command: string; args: readonly string[]; cwd: string; logFile: string }) {
    this.launched.push(request);
    return { pid: 4242 };
  }
}

interface Env {
  readonly lab: Lab;
  readonly commands: FakeCommands;
  readonly fakeLab: FakeLab;
  readonly launcher: FakeLauncher;
  readonly chooser: FakeChooser;
  readonly scanned: string[];
  readonly extensionsDir: string;
  readonly mainScript: string;
  /** Writes a fictional binary with all the marks, except the omitted ones. */
  writeBinary(file: string, omit?: readonly string[]): Promise<void>;
}

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

function binaryBytes(omit: readonly string[]): Buffer {
  const kept = STATIC_MARKS.filter((mark) => !omit.includes(mark.id)).map((mark) => mark.literal);
  return Buffer.from(`header\n${kept.join("\n--\n")}\nfooter\n`, "utf8");
}

async function setupEnv(options: { extension?: boolean } = {}): Promise<Env> {
  const lab = await createLab();
  labs.push(lab);
  const extensionsDir = join(lab.paths.userHome, ".vscode", "extensions");
  const mainScript = join(lab.root, "repo", "dist", "cli", "main.js");
  await mkdir(join(lab.root, "repo", "dist", "cli"), { recursive: true });
  await writeFile(mainScript, "// fake\n");
  const env: Env = {
    lab,
    commands: new FakeCommands(),
    fakeLab: new FakeLab(),
    launcher: new FakeLauncher(),
    chooser: new FakeChooser(),
    scanned: [],
    extensionsDir,
    mainScript,
    writeBinary: async (file, omit = []) => {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, binaryBytes(omit));
    },
  };
  await env.writeBinary(join(lab.root, "path-bin", PATH_VERSION));
  if (options.extension !== false) {
    await env.writeBinary(extensionBinary(env, EXT_VERSION));
  }
  await new (await import("../src/auto/auto-config.js")).AutoConfigStore(lab.paths.autoConfigFile).save({
    ...(await import("../src/auto/auto-config.js")).defaultAutoConfig(),
    enabled: true,
    unattended: true,
    authorizedBy: "test",
    authorizedAt: lab.clock.now().toISOString(),
  });
  return env;
}

function extensionBinary(env: Env, version: string): string {
  return join(
    env.extensionsDir,
    `anthropic.claude-code-${version}-darwin-arm64`,
    "resources",
    "native-binary",
    "claude",
  );
}

interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

async function runGuard(env: Env, args: string[], extra: Partial<GuardCliDeps> = {}): Promise<Run> {
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerGuardCommands(program, {
    platform: "macos",
    env: {
      CCA_HOME: env.lab.paths.home,
      CCA_USER_HOME: env.lab.paths.userHome,
      CCA_KEYCHAIN_BACKEND: "file",
    },
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: env.lab.clock,
    commandRunner: env.commands,
    extensionsDir: env.extensionsDir,
    resolveExecutable: async (name) => (name === "claude" ? PATH_CLAUDE : name === "wa" ? WA_PATH : null),
    writeTerminal: null,
    fileExists: async (file) =>
      file === env.mainScript ||
      (await readFile(file).then(
        () => true,
        () => false,
      )),
    resolvePath: async (file) => (file === PATH_CLAUDE ? join(env.lab.root, "path-bin", PATH_VERSION) : file),
    scan: async (file, marks) => {
      env.scanned.push(file);
      return scanBinaryForMarks(file, marks);
    },
    lab: env.fakeLab,
    launcher: env.launcher,
    chooser: env.chooser,
    repoRoot: join(env.lab.root, "repo"),
    worktreeRoot: join(env.lab.root, "wt"),
    mainScript: env.mainScript,
    nodePath: "/fake/bin/node",
    uid: 501,
    ...extra,
  });
  await program.parseAsync(["guard", ...args], { from: "user" });
  return result;
}

async function readState(env: Env) {
  return guardStateSchema.parse(JSON.parse(await readFile(env.lab.paths.guardStateFile, "utf8")));
}

async function readEvents(env: Env): Promise<Record<string, unknown>[]> {
  const text = await readFile(env.lab.paths.eventsFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("guard: cca guard check", () => {
  it("given versions already verified successfully, when it runs again, then it returns quickly without reading the binary or running the lab", async () => {
    // Given: the first run verifies both versions
    const env = await setupEnv();
    expect((await runGuard(env, ["check"])).exitCode).toBe(0);
    expect(env.fakeLab.seen.sort()).toEqual([PATH_VERSION, EXT_VERSION]);
    env.fakeLab.seen.length = 0;
    env.scanned.length = 0;
    // When
    const run = await runGuard(env, ["check"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(env.fakeLab.seen).toEqual([]);
    expect(env.scanned).toEqual([]);
    expect(run.out.join("\n")).toContain("verified before");
  });

  it("given a new version with marks and lab ok, when it runs, then it is recorded as verified in guard.json and goes to events.jsonl", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    // When
    const run = await runGuard(env, ["check", "--json"]);
    // Then
    expect(run.exitCode).toBe(0);
    const state = await readState(env);
    expect(state.verified[PATH_VERSION]).toMatchObject({
      ok: true,
      source: BinarySource.Path,
      failure: null,
    });
    expect(state.lastCheck).toMatchObject({ ok: true, versions: [PATH_VERSION] });
    expect(state.paused).toBeNull();
    expect((await readEvents(env)).map((event) => [event.type, event.action])).toEqual([
      ["guard.check", "ok"],
    ]);
    expect(env.commands.messages).toEqual([]);
  });

  it("given a mark missing from the new binary, when it runs several times, then it pauses, does not run the lab and notifies only once", async () => {
    // Given: extension version without the refresh lock
    const env = await setupEnv();
    await env.writeBinary(extensionBinary(env, EXT_VERSION), ["oauth-refresh-lock"]);
    // When
    const first = await runGuard(env, ["check", "--no-heal"]);
    const second = await runGuard(env, ["check", "--force", "--no-heal"]);
    // Then
    expect(first.exitCode).toBe(1);
    expect(second.exitCode).toBe(1);
    const state = await readState(env);
    expect(state.paused).toMatchObject({ version: EXT_VERSION, reason: "mark-missing" });
    expect(state.verified[EXT_VERSION]).toMatchObject({ ok: false, failure: "mark-missing" });
    expect(state.verified[EXT_VERSION]?.diagnostic).toContain(".oauth_refresh.lock");
    expect(env.fakeLab.seen.includes(EXT_VERSION)).toBe(false);
    expect(env.commands.messages).toHaveLength(1);
    expect(env.commands.messages[0]).toContain(`Claude Code ${EXT_VERSION}`);
    expect(env.commands.messages[0]).toContain("I paused auto-swap");
  });

  it("given the lab failing with the new binary, when it runs, then it pauses with lab-failed and notifies", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    // When
    const run = await runGuard(env, ["check", "--no-heal"]);
    // Then
    expect(run.exitCode).toBe(1);
    const state = await readState(env);
    expect(state.paused).toMatchObject({ version: PATH_VERSION, reason: "lab-failed" });
    expect(state.paused?.detail).toContain("coherent=false");
    expect(env.commands.messages).toHaveLength(1);
  });

  it("given swapping paused, when resume runs, then it only resumes if the last check passed", async () => {
    // Given: paused by a failing lab
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    await runGuard(env, ["check", "--no-heal"]);
    // When: resume with the last check failed
    const refused = await runGuard(env, ["resume"]);
    // Then
    expect(refused.exitCode).toBe(1);
    expect((await readState(env)).paused).not.toBeNull();
    // When: the lab passes again, the check is redone and it resumes
    env.fakeLab.ok = true;
    expect((await runGuard(env, ["check", "--force", "--no-heal"])).exitCode).toBe(0);
    const resumed = await runGuard(env, ["resume"]);
    // Then
    expect(resumed.exitCode).toBe(0);
    const state = await readState(env);
    expect(state.paused).toBeNull();
    expect(state.notified).toEqual([]);
    expect((await readEvents(env)).some((event) => event.type === "guard.resume")).toBe(true);
  });

  it("given no pause, when resume runs, then it says it was not paused", async () => {
    const env = await setupEnv({ extension: false });
    const run = await runGuard(env, ["resume"]);
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("was not paused");
  });

  it("given status, when paused, then it shows the version, the reason and the last check", async () => {
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    await runGuard(env, ["check", "--no-heal"]);
    const run = await runGuard(env, ["status"]);
    const text = run.out.join("\n");
    expect(text).toContain("PAUSED");
    expect(text).toContain("lab-failed");
    expect(text).toContain("did NOT pass");
  });
});

describe("guard: self-heal", () => {
  async function pausedEnv(): Promise<Env> {
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    await runGuard(env, ["check", "--no-heal"]);
    return env;
  }

  it("given swapping free, when heal runs, then it refuses and launches nothing", async () => {
    const env = await setupEnv({ extension: false });
    const run = await runGuard(env, ["heal"]);
    expect(run.exitCode).toBe(1);
    expect(env.launcher.launched).toEqual([]);
    expect(env.commands.of("git")).toEqual([]);
  });

  it("given paused, when heal runs twice, then it launches a single session, through the launcher, with branch, worktree and minimal tools", async () => {
    // Given
    const env = await pausedEnv();
    // When
    const first = await runGuard(env, ["heal"]);
    const second = await runGuard(env, ["heal"]);
    // Then
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(1);
    expect(env.launcher.launched).toHaveLength(1);
    const git = env.commands.of("git");
    expect(git).toHaveLength(1);
    expect(git[0]?.args).toEqual([
      "-C",
      join(env.lab.root, "repo"),
      "worktree",
      "add",
      join(env.lab.root, "wt", `guard-fix-${PATH_VERSION}`),
      "-b",
      `guard/fix-${PATH_VERSION}`,
      "main",
    ]);
    const launched = env.launcher.launched[0];
    expect(launched?.command).toBe("/fake/bin/node");
    const args = launched?.args ?? [];
    expect(args.slice(0, 9)).toEqual([
      env.mainScript,
      "run",
      "--auto",
      "--urgency",
      "background",
      "--quiet",
      "--folder",
      join(env.lab.root, "wt", `guard-fix-${PATH_VERSION}`),
      "--",
    ]);
    expect(args[9]).toBe("claude");
    expect(args[10]).toBe("-p");
    expect(args).toContain("--permission-mode");
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("acceptEdits");
    const allowed = args[args.indexOf("--allowedTools") + 1] ?? "";
    expect(allowed.split(" ")).toEqual(expect.arrayContaining(["Read", "Edit", "Write", "Glob", "Grep"]));
    expect(allowed).not.toContain("WebFetch");
    expect(args[args.indexOf("--disallowedTools") + 1]).toContain("Bash(git push:*)");
    const prompt = args[10 + 1] ?? "";
    expect(prompt).toContain(PATH_VERSION);
    expect(prompt).toContain("lab-failed");
    expect(prompt).toContain("coherent=false");
    expect(prompt).toContain("guard/fix-");
    expect(prompt).toContain("NEVER push");
    expect((await readState(env)).healed).toEqual([PATH_VERSION]);
  });

  it("given no account with headroom, when heal runs, then it defers without spending the attempt, records the reason and launches nothing", async () => {
    // Given
    const env = await pausedEnv();
    env.chooser.available = false;
    // When
    const run = await runGuard(env, ["heal"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(env.launcher.launched).toEqual([]);
    expect(env.commands.of("git")).toEqual([]);
    const state = await readState(env);
    expect(state.healed).toEqual([]);
    expect(state.healDeferred?.[PATH_VERSION]?.reason).toBe("no-account");
    expect((await readEvents(env)).some((event) => event.action === "deferred")).toBe(true);
  });

  it("given the wait for an account, when heal runs again before 1 hour, then it does not even look up accounts; after 1 hour with headroom, it launches and spends the attempt", async () => {
    // Given
    const env = await pausedEnv();
    env.chooser.available = false;
    await runGuard(env, ["heal"]);
    const callsAfterFirst = env.chooser.calls;
    env.chooser.available = true;
    // When / Then (too early: no lookup)
    env.lab.clock.advance(59 * 60_000);
    const early = await runGuard(env, ["heal"]);
    expect(early.exitCode).toBe(1);
    expect(env.chooser.calls).toBe(callsAfterFirst);
    expect(env.launcher.launched).toEqual([]);
    // When / Then (1 hour later, with headroom)
    env.lab.clock.advance(2 * 60_000);
    const later = await runGuard(env, ["heal"]);
    expect(later.exitCode).toBe(0);
    expect(env.launcher.launched).toHaveLength(1);
    const state = await readState(env);
    expect(state.healed).toEqual([PATH_VERSION]);
    expect(state.healDeferred?.[PATH_VERSION]).toBeUndefined();
    // And once spent, it does not try again
    env.lab.clock.advance(5 * 60 * 60_000);
    expect((await runGuard(env, ["heal"])).exitCode).toBe(1);
    expect(env.launcher.launched).toHaveLength(1);
  });

  it("given a check that pauses for a new version, when it runs without --no-heal, then it starts self-heal only once per version", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    // When
    await runGuard(env, ["check"]);
    await runGuard(env, ["check", "--force"]);
    await runGuard(env, ["check"]);
    // Then
    expect(env.launcher.launched).toHaveLength(1);
    expect(env.commands.messages[0]).toContain("I will try to fix it on my own");
  });

  it("given a check with --no-heal, when it pauses, then it does not start self-heal", async () => {
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    await runGuard(env, ["check", "--no-heal"]);
    expect(env.launcher.launched).toEqual([]);
  });

  it("given a worktree that does not open, when heal runs, then it notifies, does not launch and does not try again", async () => {
    const env = await pausedEnv();
    env.commands.failGit = true;
    const first = await runGuard(env, ["heal"]);
    const second = await runGuard(env, ["heal"]);
    expect(first.exitCode).toBe(1);
    expect(second.exitCode).toBe(1);
    expect(env.launcher.launched).toEqual([]);
    expect(env.commands.messages.at(-1)).toContain("could not even start self-heal");
    expect(env.commands.of("git")).toHaveLength(1);
  });

  it("given the prompt, when it is built, then it carries the reason, the diagnostic, the limits and the skill", () => {
    const prompt = buildHealPrompt({
      version: "9.9.9",
      pause: {
        at: "2030-01-01T00:00:00.000Z",
        version: "9.9.9",
        reason: "mark-missing",
        detail: "missing marks: x",
      },
      repoRoot: "/r",
      worktree: "/w",
      branch: "guard/fix-9.9.9",
      mainScript: "/r/dist/cli/main.js",
      nodePath: "/n",
      skillText: "TEXTO-DA-SKILL",
    });
    for (const piece of ["mark-missing", "missing marks: x", "TEXTO-DA-SKILL", "real swap", "pnpm check"]) {
      expect(prompt).toContain(piece);
    }
  });
});

describe("guard: self-heal skill text", () => {
  it("given the skill shipped in skills/claude-accounts, when it is read, then SKILL.md comes first and the references follow in name order", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    const repo = join(env.lab.root, "repo");
    await mkdir(join(repo, "skills", "claude-accounts", "references"), { recursive: true });
    await writeFile(join(repo, "skills", "claude-accounts", "SKILL.md"), "SKILL-ENTRY");
    await writeFile(join(repo, "skills", "claude-accounts", "references", "b-second.md"), "REFERENCE-B");
    await writeFile(join(repo, "skills", "claude-accounts", "references", "a-first.md"), "REFERENCE-A");
    await writeFile(join(repo, "skills", "claude-accounts", "references", "notes.txt"), "IGNORED");
    // When
    const text = await readSkillText(repo);
    // Then
    expect(text).toBe("SKILL-ENTRY\n\n---\n\nREFERENCE-A\n\n---\n\nREFERENCE-B");
  });

  it("given a repository without the skill, when it is read, then the text is empty and the prompt says so", async () => {
    const env = await setupEnv({ extension: false });
    expect(await readSkillText(join(env.lab.root, "repo"))).toBe("");
  });
});

async function writeCustomNotify(env: Env, command: string[]): Promise<void> {
  const raw = JSON.parse(await readFile(env.lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  await writeFile(env.lab.paths.autoConfigFile, JSON.stringify({ ...raw, notify: { command } }), {
    mode: 0o600,
  });
}

async function guardEvents(env: Env, type: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(env.lab.paths.eventsFile, "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.type === type);
}

describe("guard: notification channels", () => {
  it("given wa connected, when the guard pauses, then the message goes through wa notify with the text on stdin and the event records whatsapp", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    // When
    await runGuard(env, ["check", "--no-heal"]);
    // Then
    const calls = env.commands.of(WA_PATH);
    expect(calls.map((call) => call.args)).toEqual([
      ["--version"],
      ["status", "--json"],
      ["notify", "--help"],
      ["notify", "--kind", "final_report", "--source", "cca", "--text", "-"],
    ]);
    expect(calls[3]?.input).toContain("I paused auto-swap");
    expect(await guardEvents(env, "guard.notify")).toMatchObject([{ action: "sent", channel: "whatsapp" }]);
  });

  it("given wa not connected, when the guard pauses repeatedly, then the fallback handles it once, the pause stands and nothing retries", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    env.fakeLab.ok = false;
    env.commands.waStatus = '{"state":"connecting"}';
    // When
    const first = await runGuard(env, ["check", "--no-heal"]);
    await runGuard(env, ["check", "--force", "--no-heal"]);
    // Then
    expect(env.commands.messages).toEqual([]);
    expect((await readState(env)).paused).toMatchObject({ reason: "lab-failed" });
    expect((await readState(env)).notified).toHaveLength(1);
    expect(await guardEvents(env, "guard.notify")).toMatchObject([
      { action: "fallback", channel: "fallback" },
    ]);
    expect(first.out.join("\n")).toContain("Notification (not sent through WhatsApp): ");
  });

  it("given wa failing to send, when guard notify runs, then it exits 0 through the fallback and records the channel", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    env.commands.failNotify = true;
    // When
    const run = await runGuard(env, ["notify", "--text", "Short summary"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await guardEvents(env, "guard.notify")).toMatchObject([
      { action: "fallback", channel: "fallback", message: "Short summary" },
    ]);
  });

  it("given a custom notify.command, when it fails, then the event says failed, the exit code is 1 and the pause is kept", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    await writeCustomNotify(env, ["my-notifier"]);
    env.commands.failCustom = true;
    env.fakeLab.ok = false;
    // When
    await runGuard(env, ["check", "--no-heal"]);
    const run = await runGuard(env, ["notify", "--text", "x"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect((await readState(env)).paused).not.toBeNull();
    expect((await guardEvents(env, "guard.notify")).map((event) => event.action)).toEqual([
      "failed",
      "failed",
    ]);
    expect(env.commands.of(WA_PATH)).toEqual([]);
  });

  it("given a custom notify.command that works, when guard notify runs, then the text goes on its stdin and the channel is command", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    await writeCustomNotify(env, ["my-notifier", "--stdin"]);
    // When
    const run = await runGuard(env, ["notify", "--text", "Hello"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(env.commands.of("my-notifier")).toMatchObject([{ args: ["--stdin"], input: "Hello" }]);
    expect(await guardEvents(env, "guard.notify")).toMatchObject([{ action: "sent", channel: "command" }]);
  });

  it("given install-schedule with wa installed, when it runs, then the PATH has the wa folder; without wa it stays silent", async () => {
    // Given
    const env = await setupEnv();
    const plistFile = join(env.lab.root, "LaunchAgents", "com.claude-accounts.guard.plist");
    // When
    const withWa = await runGuard(env, ["install-schedule"], { launchAgentFile: plistFile });
    const plistWithWa = await readFile(plistFile, "utf8");
    const withoutWa = await runGuard(env, ["install-schedule"], {
      launchAgentFile: plistFile,
      resolveExecutable: async (name) => (name === "claude" ? PATH_CLAUDE : null),
    });
    // Then
    expect(withWa.exitCode).toBe(0);
    expect(plistWithWa).toContain("<string>/fake/bin:");
    expect(withoutWa.exitCode).toBe(0);
    expect([...withoutWa.out, ...withoutWa.err].join("\n")).not.toContain("Warning");
  });

  it("given a custom notify.command whose program is missing, when it schedules, then it warns", async () => {
    // Given
    const env = await setupEnv();
    await writeCustomNotify(env, ["my-notifier"]);
    // When
    const run = await runGuard(env, ["install-schedule"], {
      launchAgentFile: join(env.lab.root, "LaunchAgents", "g.plist"),
    });
    // Then
    expect(run.out.join("\n")).toContain('could not find "my-notifier" on the PATH');
  });
});

describe("guard: launchd scheduling (fakes)", () => {
  it("given install-schedule, when it runs, then it writes the plist with WatchPaths, StartInterval 300, RunAtLoad and loads it with bootstrap", async () => {
    // Given
    const env = await setupEnv();
    const plistFile = join(env.lab.root, "LaunchAgents", "com.claude-accounts.guard.plist");
    // When
    const run = await runGuard(env, ["install-schedule"], { launchAgentFile: plistFile });
    // Then
    expect(run.exitCode).toBe(0);
    const plist = await readFile(plistFile, "utf8");
    expect(plist).toContain("<string>com.claude-accounts.guard</string>");
    expect(plist).toContain("<string>/fake/bin/node</string>");
    expect(plist).toContain("<string>guard</string>");
    expect(plist).toContain("<string>check</string>");
    expect(plist).toContain("<key>WatchPaths</key>");
    expect(plist).toContain(`<string>${join(env.lab.root, "path-bin", PATH_VERSION)}</string>`);
    expect(plist).toContain(`<string>${env.extensionsDir}</string>`);
    expect(plist).toMatch(/<key>StartInterval<\/key>\s*<integer>300<\/integer>/u);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/u);
    expect(plist).toContain(env.lab.paths.guardLogFile);
    const launchctl = env.commands.of("launchctl").map((call) => call.args[0]);
    expect(launchctl).toEqual(["bootout", "bootstrap"]);
  });

  it("given uninstall-schedule, when it runs, then it unloads and removes the plist", async () => {
    const env = await setupEnv();
    const plistFile = join(env.lab.root, "LaunchAgents", "com.claude-accounts.guard.plist");
    await runGuard(env, ["install-schedule"], { launchAgentFile: plistFile });
    const run = await runGuard(env, ["uninstall-schedule"], { launchAgentFile: plistFile });
    expect(run.exitCode).toBe(0);
    await expect(readFile(plistFile, "utf8")).rejects.toThrow();
    expect(env.commands.of("launchctl").map((call) => call.args[0])).toEqual([
      "bootout",
      "bootstrap",
      "bootout",
    ]);
  });
});

describe("guard: Linux and WSL2 (systemd user units and no Keychain)", () => {
  const MACOS_ONLY_MARKS = STATIC_MARKS.filter((mark) => mark.platforms?.includes("macos") === true).map(
    (mark) => mark.id,
  );

  it("given install-schedule on Linux, when it runs, then it writes the service, the timer and a path unit that watches the binary and both VS Code folders, and enables them", async () => {
    // Given
    const env = await setupEnv();
    // When
    const run = await runGuard(env, ["install-schedule"], { platform: "linux", extensionsDir: undefined });
    // Then
    expect(run.exitCode).toBe(0);
    const unitDir = env.lab.paths.systemdUserDir;
    const service = await readFile(join(unitDir, "cca-guard.service"), "utf8");
    expect(service).toContain('ExecStart="/fake/bin/node" "');
    expect(service).toContain('"guard" "check"');
    expect(service).toContain(`StandardOutput=append:${env.lab.paths.guardLogFile}`);
    const timer = await readFile(join(unitDir, "cca-guard.timer"), "utf8");
    expect(timer).toContain("OnUnitActiveSec=300s");
    const pathUnit = await readFile(join(unitDir, "cca-guard.path"), "utf8");
    expect(pathUnit).toContain(`PathChanged=${join(env.lab.root, "path-bin", PATH_VERSION)}`);
    expect(pathUnit).toContain(`PathChanged=${join(env.lab.paths.userHome, ".vscode-server", "extensions")}`);
    expect(pathUnit).toContain(`PathChanged=${join(env.lab.paths.userHome, ".vscode", "extensions")}`);
    const verbs = env.commands.of("systemctl").map((call) => call.args.join(" "));
    expect(verbs[0]).toBe("--user show-environment");
    expect(verbs).toContain("--user enable cca-guard.timer cca-guard.path");
    expect(env.commands.of("launchctl")).toEqual([]);
  });

  it("given no systemd user manager, when installing on Linux, then it exits 1 with the WSL fix and writes nothing", async () => {
    // Given
    const env = await setupEnv();
    env.commands.failSystemctl = true;
    // When
    const run = await runGuard(env, ["install-schedule"], { platform: "linux", extensionsDir: undefined });
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("systemd=true");
    expect(run.err.join("\n")).toContain("wsl --shutdown");
    await expect(readdir(env.lab.paths.systemdUserDir)).rejects.toThrow();
  });

  it("given an installed guard, when uninstalling on Linux, then the three units are disabled and removed", async () => {
    // Given
    const env = await setupEnv();
    await runGuard(env, ["install-schedule"], { platform: "linux", extensionsDir: undefined });
    // When
    const run = await runGuard(env, ["uninstall-schedule"], { platform: "linux", extensionsDir: undefined });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await readdir(env.lab.paths.systemdUserDir)).toEqual([]);
    const verbs = env.commands.of("systemctl").map((call) => call.args.join(" "));
    expect(verbs).toContain("--user disable --now cca-guard.path");
    expect(verbs).toContain("--user disable --now cca-guard.timer");
  });

  it("given systemctl refuses to enable or to stop, when installing and uninstalling on Linux, then each says what to do", async () => {
    // Given
    const env = await setupEnv();
    const linux = { platform: "linux" as const, extensionsDir: undefined };
    env.commands.failSystemctlVerb = "enable";
    // When
    const installed = await runGuard(env, ["install-schedule"], linux);
    env.commands.failSystemctlVerb = "disable";
    const removed = await runGuard(env, ["uninstall-schedule"], linux);
    env.commands.failSystemctlVerb = null;
    env.commands.failSystemctl = true;
    const without = await runGuard(env, ["uninstall-schedule"], linux);
    // Then
    expect(installed.exitCode).toBe(1);
    expect(installed.err.join("\n")).toContain("systemctl --user enable --now cca-guard.timer");
    expect(removed.out.join("\n")).toContain("systemctl --user status");
    expect(without.out.join("\n")).toContain("systemd is not running");
  });

  it("given a Claude binary in the VS Code server folder, when checking on Linux, then it is found and verified, and a binary without the macOS Keychain marks still passes", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    const serverBinary = join(
      env.lab.paths.userHome,
      ".vscode-server",
      "extensions",
      `anthropic.claude-code-${EXT_VERSION}-linux-x64`,
      "resources",
      "native-binary",
      "claude",
    );
    await env.writeBinary(serverBinary, MACOS_ONLY_MARKS);
    // When
    const run = await runGuard(env, ["check"], { platform: "linux", extensionsDir: undefined });
    // Then
    expect(run.exitCode).toBe(0);
    expect(env.fakeLab.seen).toContain(EXT_VERSION);
    expect(env.scanned).toContain(serverBinary);
  });

  it("given the same binary without the Keychain marks, when checking on macOS, then the guard pauses (the marks still apply there)", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    await env.writeBinary(join(env.lab.root, "path-bin", PATH_VERSION), MACOS_ONLY_MARKS);
    // When
    const run = await runGuard(env, ["check"]);
    // Then
    expect(run.exitCode).not.toBe(0);
    expect((await readState(env)).paused).not.toBeNull();
  });

  it("given a binary without the .credentials.json mark, when checking, then Linux pauses on it and macOS does not ask for it", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    await env.writeBinary(join(env.lab.root, "path-bin", PATH_VERSION), ["credentials-file"]);
    // When
    const mac = await runGuard(env, ["check"]);
    const linux = await runGuard(env, ["check", "--force"], { platform: "linux", extensionsDir: undefined });
    // Then
    expect(mac.exitCode).toBe(0);
    expect(linux.exitCode).not.toBe(0);
    expect(linux.out.join("\n")).toContain("credentials-file");
  });

  it("given guard status on Linux, when it prints, then it says which checks are skipped and why; on macOS there is no such line", async () => {
    // Given
    const env = await setupEnv({ extension: false });
    // When
    const linux = await runGuard(env, ["status"], { platform: "linux", extensionsDir: undefined });
    const linuxJson = await runGuard(env, ["status", "--json"], {
      platform: "linux",
      extensionsDir: undefined,
    });
    const macos = await runGuard(env, ["status"]);
    // Then
    const text = linux.out.join("\n");
    expect(text).toContain("Platform: Linux. Skipped here");
    expect(text).toContain("macOS Keychain");
    for (const id of MACOS_ONLY_MARKS) expect(text).toContain(id);
    expect(text).toContain("lab-keychain-name");
    expect(JSON.parse(linuxJson.out.join("\n"))).toMatchObject({ platform: "linux" });
    expect(macos.out.join("\n")).not.toContain("Platform: Linux");
  });
});

describe("guard: no secrets in the records", () => {
  it("given a vault and slot with fictional accounts, when the guard checks, pauses, notifies and self-heals, then guard.json, events, notifications, output and the launcher log have no secret", async () => {
    // Given: fictional accounts in the file vault and in the slot
    const env = await setupEnv();
    const fiction = env.lab.accounts.a;
    if (fiction === undefined) throw new Error("fictional account a is missing");
    await env.lab.seedSlot(fiction, 1);
    await env.lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    await env.writeBinary(extensionBinary(env, EXT_VERSION), ["storage-write-lock"]);
    // When
    const run = await runGuard(env, ["check"]);
    await runGuard(env, ["status"]);
    // Then
    const haystacks = [
      await readFile(env.lab.paths.guardStateFile, "utf8"),
      await readFile(env.lab.paths.eventsFile, "utf8"),
      env.commands.messages.join("\n"),
      run.out.join("\n"),
      run.err.join("\n"),
      JSON.stringify(env.launcher.launched),
    ].join("\n");
    for (const secret of [...fiction.secrets(1), fiction.oauthAccount.emailAddress as string]) {
      expect(haystacks).not.toContain(secret);
    }
    expect(haystacks).toContain("guard.check");
  });
});

describe("guard: building blocks", () => {
  it("given a file with a mark cut at the boundary of two chunks, when it scans, then it finds it", async () => {
    const env = await setupEnv({ extension: false });
    const mark: StaticMark = { id: "x", literal: "MARK-AT-BOUNDARY", reason: "test" };
    const chunk = 8 * 1024 * 1024;
    const bytes = Buffer.alloc(chunk + 64, 0x41);
    Buffer.from(mark.literal).copy(bytes, chunk - 5);
    const file = join(env.lab.root, "large.bin");
    await writeFile(file, bytes);
    const result = await scanBinaryForMarks(file, [mark, { id: "y", literal: "ABSENT", reason: "test" }]);
    expect(result.found.map((entry) => entry.id)).toEqual(["x"]);
    expect(result.missing.map((entry) => entry.id)).toEqual(["y"]);
  });

  it("given a version output and a folder name, when parsed, then it returns the version or null", () => {
    expect(parseClaudeVersionOutput("2.1.332 (Claude Code)\n")).toBe("2.1.332");
    expect(parseClaudeVersionOutput("any error")).toBeNull();
    expect(parseExtensionFolder("anthropic.claude-code-2.1.337-darwin-arm64")).toBe("2.1.337");
    expect(parseExtensionFolder("other.extension-1.0.0")).toBeNull();
  });

  it("given the same version on the PATH and in the extension, when it discovers, then it counts once, the PATH one, in ascending order", async () => {
    const found = await discoverBinaries({
      commands: { run: async () => "2.1.337 (Claude Code)" },
      resolveExecutable: async () => "/p/claude",
      extensionsDir: "/ext",
      fileExists: async () => true,
      listDirectory: async () => [
        "anthropic.claude-code-2.1.337-darwin-arm64",
        "anthropic.claude-code-2.1.40-darwin-arm64",
        "junk",
      ],
      resolvePath: async (file) => file,
    });
    expect(found.map((binary) => [binary.version, binary.source])).toEqual([
      ["2.1.40", BinarySource.Extension],
      ["2.1.337", BinarySource.Path],
    ]);
  });
});

describe("guard: local router (optional, never pauses swapping)", () => {
  class StubRouterProbe implements RouterProbe {
    up = true;
    async health() {
      return { up: this.up };
    }
  }

  it("given the router installed and down, when the guard checks, then it warns, records it in guard.json and swapping is NOT paused", async () => {
    // Given
    const env = await setupEnv();
    await new RouterSettings(env.lab.paths).install(20_992, env.lab.clock.now());
    const probe = new StubRouterProbe();
    probe.up = false;
    // When
    const run = await runGuard(env, ["check"], { routerProbe: probe });
    const status = await runGuard(env, ["status"], { routerProbe: probe });
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("router problem");
    const state = await readState(env);
    expect(state.paused).toBeNull();
    expect(state.router?.ok).toBe(false);
    expect(status.out.join("\n")).toContain("Local router: PROBLEM");
    expect(status.out.join("\n")).toContain("FREE");
  });

  it("given the router installed and up, when the guard checks, then the status shows ok", async () => {
    // Given
    const env = await setupEnv();
    await new RouterSettings(env.lab.paths).install(20_992, env.lab.clock.now());
    // When
    await runGuard(env, ["check"], { routerProbe: new StubRouterProbe() });
    const status = await runGuard(env, ["status"], { routerProbe: new StubRouterProbe() });
    // Then
    expect(status.out.join("\n")).toContain("Local router: ok");
    expect(status.out.join("\n")).toContain("up on port 20992");
  });

  it("given the router up but settings.json edited after the install, when the guard checks, then the detail says it no longer points to it", async () => {
    // Given
    const env = await setupEnv();
    const settings = new RouterSettings(env.lab.paths);
    await settings.install(20_992, env.lab.clock.now());
    const file = join(env.lab.paths.userHome, ".claude", "settings.json");
    await writeFile(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" } }));
    // When
    await runGuard(env, ["check"], { routerProbe: new StubRouterProbe() });
    // Then
    const state = await readState(env);
    expect(state.router?.ok).toBe(true);
    expect(state.router?.detail).toContain("no longer points to it");
  });

  it("given the router not installed, when the guard checks, then it neither asks nor records anything about it", async () => {
    // Given
    const env = await setupEnv();
    const probe = new StubRouterProbe();
    probe.up = false;
    // When
    const run = await runGuard(env, ["check"], { routerProbe: probe });
    // Then
    expect(run.out.join("\n")).not.toContain("router");
    expect((await readState(env)).router).toBeUndefined();
  });

  it("given a broken settings.json, when the guard checks, then the router check is skipped and the guard still finishes", async () => {
    // Given
    const env = await setupEnv();
    await mkdir(join(env.lab.paths.userHome, ".claude"), { recursive: true });
    await writeFile(join(env.lab.paths.userHome, ".claude", "settings.json"), "{ broken");
    await writeFile(env.lab.paths.routerInstallStateFile, "{ broken");
    // When
    const run = await runGuard(env, ["check"], { routerProbe: new StubRouterProbe() });
    // Then
    expect(run.exitCode).toBe(0);
    expect((await readState(env)).router).toBeUndefined();
  });
});

describe("guard schedule --json", () => {
  it("given install-schedule --json and then uninstall-schedule --json, when they run, then both print {version, ok, messages}", async () => {
    // Given
    const env = await setupEnv();
    const plistFile = join(env.lab.root, "LaunchAgents", "com.claude-accounts.guard.plist");
    // When
    const installed = await runGuard(env, ["install-schedule", "--json"], { launchAgentFile: plistFile });
    const removed = await runGuard(env, ["uninstall-schedule", "--json"], { launchAgentFile: plistFile });
    // Then
    expect(installed.exitCode).toBe(0);
    expect(JSON.parse(installed.out.join(""))).toMatchObject({ version: 1, ok: true });
    expect(JSON.parse(removed.out.join(""))).toMatchObject({ version: 1, ok: true });
    expect(installed.err).toEqual([]);
  });
});
