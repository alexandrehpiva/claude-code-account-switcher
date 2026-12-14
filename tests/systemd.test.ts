import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandError, type CommandRunner } from "../src/auto/command-runner.js";
import {
  assertSafeUnitText,
  buildPathUnit,
  buildServiceUnit,
  buildTimerUnit,
  installUnits,
  lingerWarning,
  probeSystemdJob,
  quoteEnvironment,
  quoteExecArgument,
  removeUnits,
  restartSystemdJob,
  SYSTEMD_UNAVAILABLE_MESSAGE,
  SystemdUnavailableError,
  systemdJobUnits,
  systemdUserAvailable,
  writeUnitFile,
} from "../src/auto/systemd.js";
import { ScheduledJob } from "../src/core/platform.js";

interface Call {
  readonly command: string;
  readonly args: readonly string[];
}

class FakeSystemctl implements CommandRunner {
  readonly calls: Call[] = [];
  /** Argument lists (joined by a space) that fail. */
  readonly failing = new Set<string>();
  unavailable = false;
  answers = new Map<string, string>();
  async run(command: string, args: readonly string[]): Promise<string> {
    this.calls.push({ command, args });
    const joined = args.join(" ");
    if (this.unavailable || this.failing.has(joined)) throw new CommandError("failed", "");
    return this.answers.get(joined) ?? "";
  }
  get verbs(): string[] {
    return this.calls.map((call) => call.args.join(" "));
  }
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "cca-systemd-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("unit text", () => {
  it("given a path with spaces, quotes, percent and dollar signs, when quoting an ExecStart argument, then systemd reads it back literally", () => {
    // When / Then
    expect(quoteExecArgument("/opt/my node/bin/node")).toBe('"/opt/my node/bin/node"');
    expect(quoteExecArgument('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(quoteExecArgument("100%")).toBe('"100%%"');
    expect(quoteExecArgument("$HOME")).toBe('"$$HOME"');
  });

  it("given an environment value, when quoting it, then the assignment is one quoted word and % is literal", () => {
    // When / Then
    expect(quoteEnvironment("CCA_HOME", "/home/x y/%h")).toBe('"CCA_HOME=/home/x y/%%h"');
  });

  it("given a line break or a control character, when checking text for a unit, then it is refused so no directive can be injected", () => {
    // When / Then
    expect(() => assertSafeUnitText("ok /path")).not.toThrow();
    expect(() => assertSafeUnitText("a\nExecStartPre=/bin/evil")).toThrow(/control character/);
    expect(() => assertSafeUnitText("a\rb")).toThrow();
    expect(() => assertSafeUnitText("a\u0000b")).toThrow();
    expect(() => quoteExecArgument("x\ny")).toThrow();
    expect(() => quoteEnvironment("A", "x\ny")).toThrow();
    expect(() =>
      buildServiceUnit({
        description: "d",
        execArgs: ["/bin/node"],
        logFile: "/tmp/log\nExecStartPre=/bin/evil",
        pathDirs: ["/usr/bin"],
        extraEnv: {},
        kind: "oneshot",
      }),
    ).toThrow();
  });

  it("given a oneshot job, when building the service, then it runs once, logs to the file and has no restart policy", () => {
    // When
    const text = buildServiceUnit({
      description: "one run",
      execArgs: ["/usr/bin/node", "/repo/dist/cli/main.js", "auto", "--scheduled"],
      logFile: "/home/u/.claude-accounts/auto.log",
      pathDirs: ["/usr/bin", "/bin"],
      extraEnv: { CCA_HOME: "/home/u/.cca" },
      kind: "oneshot",
    });

    // Then
    expect(text).toContain("Type=oneshot");
    expect(text).toContain('ExecStart="/usr/bin/node" "/repo/dist/cli/main.js" "auto" "--scheduled"');
    expect(text).toContain('Environment="PATH=/usr/bin:/bin"');
    expect(text).toContain('Environment="CCA_HOME=/home/u/.cca"');
    expect(text).toContain("StandardOutput=append:/home/u/.claude-accounts/auto.log");
    expect(text).toContain("StandardError=append:/home/u/.claude-accounts/auto.log");
    expect(text).not.toContain("Restart=");
  });

  it("given the router, when building a simple service, then systemd restarts it and starts it with the user session", () => {
    // When
    const text = buildServiceUnit({
      description: "router",
      execArgs: ["/usr/bin/node", "/repo/dist/cli/main.js", "router", "serve"],
      logFile: "/home/u/router.log",
      pathDirs: ["/usr/bin"],
      extraEnv: {},
      kind: "simple",
    });

    // Then
    expect(text).toContain("Type=simple");
    expect(text).toContain("Restart=always");
    expect(text).toContain("WantedBy=default.target");
  });

  it("given a timer and a path unit, when building them, then the timer repeats and the path unit watches every path", () => {
    // When
    const timer = buildTimerUnit({
      description: "t",
      service: "cca-auto.service",
      firstRunSeconds: 10,
      intervalSeconds: 60,
    });
    const path = buildPathUnit({
      description: "p",
      service: "cca-guard.service",
      watchPaths: ["/a/claude", "/b/versions"],
    });

    // Then
    expect(timer).toContain("OnActiveSec=10s");
    expect(timer).toContain("OnUnitActiveSec=60s");
    expect(timer).toContain("Unit=cca-auto.service");
    expect(timer).toContain("WantedBy=timers.target");
    expect(path).toContain("PathChanged=/a/claude\nPathChanged=/b/versions");
    expect(path).toContain("Unit=cca-guard.service");
  });
});

describe("writing and removing units", () => {
  it("given a unit, when writing it, then the file is there and no temporary file is left", async () => {
    // When
    await writeUnitFile(join(dir, "user", "cca-x.service"), "[Unit]\n");

    // Then
    expect(await readFile(join(dir, "user", "cca-x.service"), "utf8")).toBe("[Unit]\n");
    expect(await readdir(join(dir, "user"))).toEqual(["cca-x.service"]);
  });

  it("given a symbolic link where the unit goes, when writing, then the link is replaced and its target is untouched", async () => {
    // Given
    const outside = join(dir, "outside");
    await writeFile(outside, "keep", "utf8");
    await mkdir(join(dir, "user"));
    await symlink(outside, join(dir, "user", "cca-x.service"));

    // When
    await writeUnitFile(join(dir, "user", "cca-x.service"), "[Unit]\n");

    // Then
    expect(await readFile(outside, "utf8")).toBe("keep");
    expect((await stat(join(dir, "user", "cca-x.service"))).isFile()).toBe(true);
    expect(await readFile(join(dir, "user", "cca-x.service"), "utf8")).toBe("[Unit]\n");
  });

  it("given systemd does not answer, when installing, then it fails with the exact fix and writes nothing", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.unavailable = true;

    // When
    const attempt = installUnits(commands, join(dir, "user"), {
      files: [{ name: "cca-x.service", text: "x" }],
      enable: ["cca-x.service"],
      start: [],
    });

    // Then
    await expect(attempt).rejects.toBeInstanceOf(SystemdUnavailableError);
    await expect(attempt).rejects.toThrow(/systemd=true/);
    await expect(attempt).rejects.toThrow(/wsl --shutdown/);
    await expect(stat(join(dir, "user"))).rejects.toThrow();
    expect(SYSTEMD_UNAVAILABLE_MESSAGE).toContain("/etc/wsl.conf");
    expect(await systemdUserAvailable(commands)).toBe(false);
  });

  it("given systemd answers, when installing, then it checks first, writes, reloads, enables and starts in that order", async () => {
    // Given
    const commands = new FakeSystemctl();

    // When
    const outcome = await installUnits(commands, join(dir, "user"), {
      files: [{ name: "cca-x.timer", text: "t" }],
      enable: ["cca-x.timer"],
      start: ["cca-x.timer"],
    });

    // Then
    expect(outcome.ok).toBe(true);
    expect(commands.verbs).toEqual([
      "--user show-environment",
      "--user daemon-reload",
      "--user enable cca-x.timer",
      "--user restart cca-x.timer",
    ]);
    expect(await readFile(join(dir, "user", "cca-x.timer"), "utf8")).toBe("t");
  });

  it("given systemctl refuses to enable, when installing, then it reports how to enable by hand", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.failing.add("--user enable cca-x.timer");

    // When
    const outcome = await installUnits(commands, join(dir, "user"), {
      files: [{ name: "cca-x.timer", text: "t" }],
      enable: ["cca-x.timer"],
      start: [],
    });

    // Then
    expect(outcome.ok).toBe(false);
    expect(outcome.failure).toContain(
      "systemctl --user daemon-reload && systemctl --user enable --now cca-x.timer",
    );
  });

  it("given installed units, when removing with systemd, then it disables them now, deletes the files and reloads", async () => {
    // Given
    const commands = new FakeSystemctl();
    await mkdir(join(dir, "user"));
    await writeFile(join(dir, "user", "cca-x.timer"), "t");

    // When
    const outcome = await removeUnits(commands, join(dir, "user"), ["cca-x.timer"]);

    // Then
    expect(outcome.unloaded).toBe(true);
    expect(commands.verbs).toContain("--user disable --now cca-x.timer");
    expect(commands.verbs).toContain("--user daemon-reload");
    expect(commands.verbs.at(-1)).toBe("--user reset-failed cca-x.timer");
    await expect(stat(join(dir, "user", "cca-x.timer"))).rejects.toThrow();
  });

  it("given no systemd, when removing, then only the files go and nothing else is attempted", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.unavailable = true;
    await mkdir(join(dir, "user"));
    await writeFile(join(dir, "user", "cca-x.timer"), "t");

    // When
    const outcome = await removeUnits(commands, join(dir, "user"), ["cca-x.timer"]);

    // Then
    expect(outcome.available).toBe(false);
    expect(commands.verbs).toEqual(["--user show-environment"]);
    await expect(stat(join(dir, "user", "cca-x.timer"))).rejects.toThrow();
  });
});

describe("probing and restarting a job", () => {
  it("given an armed timer job with a live process, when probing, then it is loaded and has the pid", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.answers.set(
      "--user show cca-auto.service --property=LoadState,MainPID",
      "LoadState=loaded\nMainPID=4242\n",
    );
    commands.answers.set("--user show cca-auto.timer --property=ActiveState", "ActiveState=active\n");

    // When
    const probe = await probeSystemdJob(commands, ScheduledJob.Auto);

    // Then
    expect(probe).toEqual({ loaded: true, pid: 4242 });
  });

  it("given an inactive timer, when probing, then the job is not armed", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.answers.set(
      "--user show cca-guard.service --property=LoadState,MainPID",
      "LoadState=loaded\nMainPID=0\n",
    );
    commands.answers.set("--user show cca-guard.timer --property=ActiveState", "ActiveState=inactive\n");

    // When / Then
    expect(await probeSystemdJob(commands, ScheduledJob.Guard)).toEqual({ loaded: false, pid: null });
  });

  it("given an unknown unit or a systemctl failure, when probing, then it is not loaded", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.answers.set(
      "--user show cca-router.service --property=LoadState,MainPID",
      "LoadState=not-found\n",
    );

    // When / Then
    expect(await probeSystemdJob(commands, ScheduledJob.Router)).toEqual({ loaded: false, pid: null });
    commands.unavailable = true;
    expect(await probeSystemdJob(commands, ScheduledJob.Router)).toEqual({ loaded: false, pid: null });
  });

  it("given an armed job, when restarting, then it restarts the service without blocking; given one that is installed but not armed, then it enables the timer", async () => {
    // Given
    const armed = new FakeSystemctl();
    const dormant = new FakeSystemctl();

    // When
    const first = await restartSystemdJob(armed, ScheduledJob.Auto, { installed: true, armed: true });
    const second = await restartSystemdJob(dormant, ScheduledJob.Auto, { installed: true, armed: false });
    const third = await restartSystemdJob(dormant, ScheduledJob.Auto, { installed: false, armed: false });

    // Then
    expect(first.ok).toBe(true);
    expect(armed.verbs).toEqual(["--user --no-block restart cca-auto.service"]);
    expect(second.ok).toBe(true);
    expect(dormant.verbs).toEqual([
      "--user enable --now cca-auto.timer",
      "--user --no-block start cca-auto.service",
    ]);
    expect(third.ok).toBe(false);
  });

  it("given a failing systemctl, when restarting, then it says it was refused", async () => {
    // Given
    const commands = new FakeSystemctl();
    commands.unavailable = true;

    // When / Then
    expect(await restartSystemdJob(commands, ScheduledJob.Guard, { installed: true, armed: true })).toEqual({
      ok: false,
      how: "systemctl refused",
    });
  });

  it("given lingering is off, when asking for the warning, then it tells how to turn it on; given on or unreadable, then null", async () => {
    // Given
    const off: CommandRunner = { run: async () => "no\n" };
    const on: CommandRunner = { run: async () => "yes\n" };
    const broken: CommandRunner = {
      run: async () => {
        throw new CommandError("failed", "");
      },
    };

    // When / Then
    expect(await lingerWarning(off)).toContain("loginctl enable-linger");
    expect(await lingerWarning(on)).toBeNull();
    expect(await lingerWarning(broken)).toBeNull();
    expect(systemdJobUnits[ScheduledJob.Guard].path).toBe("cca-guard.path");
  });
});
