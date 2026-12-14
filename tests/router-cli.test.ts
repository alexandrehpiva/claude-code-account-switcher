import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandError, type CommandRunner } from "../src/auto/command-runner.js";
import { type RouterCliDeps, registerRouterCommands } from "../src/cli/router-commands.js";
import { RouterStateFile } from "../src/router/router-events.js";
import type { RouterHealth } from "../src/router/router-probe.js";
import { buildRouterPlist } from "../src/router/router-service.js";
import { resolveUpstreamUrl } from "../src/router/serve.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";
import { FakeHttpService, messagesBody, send } from "./router-support.js";

const CLIENT_TOKEN = "sk-ant-oat01-FICTIONAL";

class FakeCommands implements CommandRunner {
  readonly calls: Array<{ command: string; args: readonly string[]; input: string | undefined }> = [];
  failBootstrap = false;
  failKickstart = false;
  failBootout = false;
  /** `systemctl --user` does not answer (no systemd user manager). */
  failSystemctl = false;
  /** One `systemctl --user` verb is refused while the manager answers. */
  failSystemctlVerb: string | null = null;
  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === "launchctl" && args[0] === "kickstart" && this.failKickstart) {
      throw new CommandError("refused", "");
    }
    if (command === "launchctl" && args[0] === "bootout" && this.failBootout) {
      throw new CommandError("refused", "");
    }
    if (command === "launchctl" && args[0] === "bootstrap" && this.failBootstrap) {
      throw new CommandError("refused", "");
    }
    if (command === "systemctl" && this.failSystemctl) throw new CommandError("refused", "");
    if (command === "systemctl" && args[1] === this.failSystemctlVerb) throw new CommandError("refused", "");
    return "";
  }
  systemctlVerbs(): string[] {
    return this.calls.filter((call) => call.command === "systemctl").map((call) => call.args.join(" "));
  }
  verbs(): string[] {
    return this.calls.filter((call) => call.command === "launchctl").map((call) => call.args[0] ?? "");
  }
}

let box: Sandbox;
let commands: FakeCommands;
let probeResult: RouterHealth;
let clockMs: number;
let mainScript: string;
let settingsFile: string;

beforeEach(async () => {
  box = await makeSandbox();
  commands = new FakeCommands();
  probeResult = { up: true };
  clockMs = 0;
  await mkdir(join(box.userHome, ".claude"), { recursive: true });
  await mkdir(box.home, { recursive: true });
  mainScript = join(box.root, "repo", "dist", "cli", "main.js");
  await mkdir(join(box.root, "repo", "dist", "cli"), { recursive: true });
  await writeFile(mainScript, "// fake\n");
  settingsFile = join(box.userHome, ".claude", "settings.json");
});
afterEach(async () => {
  await box.cleanup();
});

const env = () => ({ CCA_HOME: box.home, CCA_USER_HOME: box.userHome, CCA_KEYCHAIN_BACKEND: "file" });

function deps(extra: Partial<RouterCliDeps> = {}): RouterCliDeps {
  return {
    env: env(),
    commands,
    uid: 501,
    nodePath: "/fake/bin/node",
    mainScript,
    probe: { health: async () => probeResult },
    fileExists: async (file) => {
      try {
        await stat(file);
        return true;
      } catch {
        return false;
      }
    },
    sleep: async (ms) => {
      clockMs += ms;
    },
    nowMs: () => clockMs,
    clock: new FakeClock(NOW),
    ...extra,
  };
}

interface Out {
  out: string[];
  err: string[];
  exitCode: number;
}

async function runRouter(args: string[], extra: Partial<RouterCliDeps> = {}): Promise<Out> {
  const result: Out = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerRouterCommands(program, {
    platform: "macos",
    ...deps(extra),
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
  });
  await program.parseAsync(["router", ...args], { from: "user" });
  return result;
}

const runLinuxRouter = (args: string[], extra: Partial<RouterCliDeps> = {}) =>
  runRouter(args, { platform: "linux", ...extra });

const readSettings = async () => JSON.parse(await readFile(settingsFile, "utf8")) as Record<string, unknown>;

describe("cca router install / uninstall", () => {
  it("given settings with the user's hooks, when installing, then it writes the plist (KeepAlive, RunAtLoad, router serve, no secret), waits for the router and only then points settings at it with ASSUME_FIRST_PARTY", async () => {
    // Given
    const original = { hooks: { Stop: [] }, env: { FOO: "bar" } };
    await writeFile(settingsFile, JSON.stringify(original));
    // When
    const run = await runRouter(["install"]);
    // Then
    expect(run.exitCode).toBe(0);
    const plist = await readFile(box.paths.routerLaunchAgentFile, "utf8");
    for (const arg of ["/fake/bin/node", mainScript, "router", "serve"])
      expect(plist).toContain(`<string>${arg}</string>`);
    expect(plist).toContain("<string>com.claude-accounts.router</string>");
    expect(plist).toMatch(/<key>KeepAlive<\/key>\s*<true\/>/u);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/u);
    expect(plist).not.toContain("token");
    expect(commands.verbs()).toEqual(["bootout", "bootstrap"]);
    const settings = await readSettings();
    expect(settings.hooks).toEqual(original.hooks);
    expect(settings.env).toEqual({
      FOO: "bar",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:20992",
      _CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL: "1",
    });
    const text = run.out.join("\n");
    expect(text).toContain("reopen each one once");
    expect(text).toContain("cca router uninstall");
  });

  it("given --port, when installing, then it writes the port to router.json and to settings; reinstalling on another port moves the address and the uninstall still restores the original", async () => {
    // Given
    const original = { env: { FOO: "bar" } };
    await writeFile(settingsFile, JSON.stringify(original));
    await runRouter(["install", "--port", "21000"]);
    expect(JSON.parse(await readFile(box.paths.routerConfigFile, "utf8"))).toEqual({
      version: 1,
      port: 21000,
      interceptor: {
        enabled: true,
        maxWaitSeconds: 90,
        releaseSpacingMs: 150,
        preventivePercent: 99,
        maxQueued: 256,
      },
    });
    expect(((await readSettings()).env as Record<string, string>).ANTHROPIC_BASE_URL).toBe(
      "http://127.0.0.1:21000",
    );
    // When
    await runRouter(["install", "--port", "21001"]);
    const moved = ((await readSettings()).env as Record<string, string>).ANTHROPIC_BASE_URL;
    await runRouter(["uninstall"]);
    // Then
    expect(moved).toBe("http://127.0.0.1:21001");
    expect(await readSettings()).toEqual(original);
  });

  it("given an invalid port, when installing, then it refuses without writing anything", async () => {
    // When
    const run = await runRouter(["install", "--port", "99999"]);
    // Then
    expect(run.exitCode).toBe(1);
    await expect(readFile(box.paths.routerConfigFile, "utf8")).rejects.toThrow();
    await expect(readFile(box.paths.routerLaunchAgentFile, "utf8")).rejects.toThrow();
  });

  it("given that the router does not come up, when installing, then it does NOT touch settings (no new session ends up pointing at a dead router)", async () => {
    // Given
    const original = { env: { FOO: "bar" } };
    await writeFile(settingsFile, JSON.stringify(original));
    probeResult = { up: false };
    // When
    const run = await runRouter(["install"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("did not answer");
    expect(await readSettings()).toEqual(original);
  });

  it("given that launchctl refuses to load, when installing, then there is a clear error and settings are untouched", async () => {
    // Given
    commands.failBootstrap = true;
    // When
    const run = await runRouter(["install"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("launchctl");
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();
  });

  it("given dist/ not built, when installing, then it says to run pnpm build", async () => {
    // When
    const run = await runRouter(["install"], { mainScript: join(box.root, "nao-existe.js") });
    // Then
    expect(run.err.join("\n")).toContain("pnpm build");
  });

  it("given an ANTHROPIC_BASE_URL of the user's own, when installing and uninstalling, then it warns that the router forwards to Anthropic and gives theirs back", async () => {
    // Given
    const original = { env: { ANTHROPIC_BASE_URL: "https://gateway.example.invalid" } };
    await writeFile(settingsFile, JSON.stringify(original));
    // When
    const installed = await runRouter(["install"]);
    await runRouter(["uninstall"]);
    // Then
    expect(installed.out.join("\n")).toContain("gateway.example.invalid");
    expect(await readSettings()).toEqual(original);
  });

  it("given that the user changed ANTHROPIC_BASE_URL after installing, when uninstalling, then their value stays and the message says so", async () => {
    // Given
    await runRouter(["install"]);
    const settings = await readSettings();
    (settings.env as Record<string, string>).ANTHROPIC_BASE_URL = "http://127.0.0.1:9999";
    await writeFile(settingsFile, JSON.stringify(settings));
    // When
    const run = await runRouter(["uninstall"]);
    // Then
    expect(((await readSettings()).env as Record<string, string>).ANTHROPIC_BASE_URL).toBe(
      "http://127.0.0.1:9999",
    );
    expect(run.out.join("\n")).toContain("Left as they were");
  });

  it("given an uninstall, when it runs, then it unloads launchd, removes the plist and warns about open sessions", async () => {
    // Given
    await runRouter(["install"]);
    commands.calls.length = 0;
    // When
    const run = await runRouter(["uninstall"]);
    // Then
    expect(commands.verbs()).toEqual(["bootout"]);
    await expect(readFile(box.paths.routerLaunchAgentFile, "utf8")).rejects.toThrow();
    expect(run.out.join("\n")).toContain("stop connecting");
  });

  it("given a corrupted install state, when installing or uninstalling, then it refuses without writing and explains", async () => {
    // Given
    await runRouter(["install"]);
    await writeFile(box.paths.routerInstallStateFile, "{ broken");
    const before = await readFile(settingsFile, "utf8");
    // When
    const uninstall = await runRouter(["uninstall"]);
    const install = await runRouter(["install"]);
    // Then
    expect(uninstall.err.join("\n")).toContain("is not valid JSON");
    expect(install.err.join("\n")).toContain("is not valid JSON");
    expect(await readFile(settingsFile, "utf8")).toBe(before);
    expect(await readFile(box.paths.routerInstallStateFile, "utf8")).toBe("{ broken");
  });

  it("given settings with invalid JSON, when installing, then it refuses without changing the file", async () => {
    // Given
    await writeFile(settingsFile, "{ broken");
    // When
    const run = await runRouter(["install"]);
    // Then
    expect(run.err.join("\n")).toContain("is not valid JSON");
    expect(await readFile(settingsFile, "utf8")).toBe("{ broken");
  });
});

describe("cca router on Linux (systemd user service)", () => {
  const unitFile = () => join(box.paths.systemdUserDir, "cca-router.service");

  it("given install on Linux, when it runs, then it writes cca-router.service (always restarted, no secret), enables and starts it, and only then points settings at the router", async () => {
    // Given
    await writeFile(settingsFile, JSON.stringify({ env: { FOO: "bar" } }));
    // When
    const run = await runLinuxRouter(["install"]);
    // Then
    expect(run.exitCode).toBe(0);
    const unit = await readFile(unitFile(), "utf8");
    expect(unit).toContain(`ExecStart="/fake/bin/node" "${mainScript}" "router" "serve"`);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).not.toContain("token");
    expect(commands.systemctlVerbs()).toEqual([
      "--user show-environment",
      "--user daemon-reload",
      "--user enable cca-router.service",
      "--user restart cca-router.service",
    ]);
    expect(commands.verbs()).toEqual([]);
    const settings = (await readSettings()).env as Record<string, string>;
    expect(settings.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:20992");
    expect(settings.FOO).toBe("bar");
  });

  it("given no systemd user manager, when installing on Linux, then it fails with the WSL fix and touches neither the unit folder nor settings", async () => {
    // Given
    commands.failSystemctl = true;
    // When
    const run = await runLinuxRouter(["install"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("systemd=true");
    expect(run.err.join("\n")).toContain("wsl --shutdown");
    await expect(stat(unitFile())).rejects.toThrow();
    await expect(readFile(settingsFile, "utf8")).rejects.toThrow();
  });

  it("given an installed router, when uninstalling on Linux, then the unit is disabled and removed and settings come back as they were", async () => {
    // Given
    const original = { env: { FOO: "bar" } };
    await writeFile(settingsFile, JSON.stringify(original));
    await runLinuxRouter(["install"]);
    commands.calls.length = 0;
    // When
    const run = await runLinuxRouter(["uninstall"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(commands.systemctlVerbs()).toContain("--user disable --now cca-router.service");
    await expect(stat(unitFile())).rejects.toThrow();
    expect(await readSettings()).toEqual(original);
  });

  it("given systemctl refuses each step, when installing, stopping and uninstalling on Linux, then settings stay safe and each message says what happened", async () => {
    // Given
    commands.failSystemctlVerb = "enable";
    // When
    const install = await runLinuxRouter(["install"]);
    commands.failSystemctlVerb = null;
    await runLinuxRouter(["install"]);
    commands.failSystemctlVerb = "stop";
    const stop = await runLinuxRouter(["stop"]);
    commands.failSystemctlVerb = "disable";
    const uninstall = await runLinuxRouter(["uninstall"]);
    commands.failSystemctlVerb = null;
    commands.failSystemctl = true;
    const without = await runLinuxRouter(["uninstall"]);
    // Then
    expect(install.exitCode).toBe(1);
    expect(install.err.join("\n")).toContain("systemctl --user enable --now cca-router.service");
    expect(stop.out.join("\n")).toContain("nothing to stop");
    expect(uninstall.out.join("\n")).toContain("systemctl --user status cca-router.service");
    expect(without.out.join("\n")).toContain("systemd is not running");
  });

  it("given status, start and stop on Linux, when they run, then they talk to systemd and say systemd, not launchd", async () => {
    // Given
    await runLinuxRouter(["install"]);
    commands.calls.length = 0;
    // When
    const status = await runLinuxRouter(["status"]);
    const stop = await runLinuxRouter(["stop"]);
    const start = await runLinuxRouter(["start"]);
    // Then
    expect(status.out.join("\n")).toContain("systemd schedule: installed.");
    expect(status.out.join("\n")).not.toContain("launchd");
    expect(commands.systemctlVerbs()).toContain("--user stop cca-router.service");
    expect(commands.systemctlVerbs()).toContain("--user restart cca-router.service");
    expect(stop.exitCode).toBe(0);
    expect(start.exitCode).toBe(0);
    expect(commands.verbs()).toEqual([]);
  });

  it("given a router that was never installed, when running status on Linux, then it says the systemd schedule is not installed", async () => {
    // When
    const run = await runLinuxRouter(["status"]);
    // Then
    expect(run.out.join("\n")).toContain("systemd schedule: not installed.");
  });
});

describe("cca router status / start / stop", () => {
  it("given a router that is up, when running status, then it shows the port, the last decision, whether it is installed and scheduled, and the reopen note", async () => {
    // Given
    await new RouterStateFile(box.paths.routerStateFile).write({
      version: 1,
      pid: 1,
      port: 20992,
      startedAt: "2026-12-08T10:00:00.000Z",
      lastDecision: {
        at: "2026-12-08T15:30:00.000Z",
        route: "anthropic",
        reason: "plan-limit-no-slack-passthrough",
        path: "/v1/messages",
      },
    });
    // When
    const run = await runRouter(["status"]);
    // Then
    const text = run.out.join("\n");
    expect(run.exitCode).toBe(0);
    expect(text).toContain("UP on port 20992");
    expect(text).toContain(
      "Last decision: 2026-12-08 15:30 UTC, route anthropic, reason plan-limit-no-slack-passthrough (/v1/messages).",
    );
    expect(text).toContain("Installed in settings.json: no");
    expect(text).toContain("launchd schedule: not installed.");
    expect(text).toContain("reopened once");
  });

  it("given no decision recorded yet and a settings.json edited after the install, when running status, then it says so", async () => {
    // Given
    await runRouter(["install"]);
    await writeFile(settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9999" } }));
    // When
    const run = await runRouter(["status"]);
    // Then
    const text = run.out.join("\n");
    expect(text).toContain("Last decision: none recorded yet.");
    expect(text).toContain("now points somewhere else");
    expect(text).toContain("launchd schedule: installed.");
  });

  it("given a router that is down, when running status, then it exits with code 1 and says how to start it", async () => {
    // Given
    probeResult = { up: false };
    // When
    const run = await runRouter(["status"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.out.join("\n")).toContain("DOWN");
    expect(run.out.join("\n")).toContain("cca router start");
    expect(run.out.join("\n")).toContain("Installed in settings.json: no");
  });

  it("given --json, when running status, then the output is stable", async () => {
    // Given
    await runRouter(["install"]);
    // When
    const run = await runRouter(["status", "--json"]);
    // Then
    const parsed = JSON.parse(run.out.join("\n")) as Record<string, unknown>;
    expect(parsed).toEqual({
      version: 1,
      up: true,
      port: 20992,
      startedAt: null,
      lastDecision: null,
      scheduled: true,
      installedInSettings: true,
      settingsPointsToRouter: true,
    });
  });

  it("given a router that is down, when running status --json, then it exits with code 1", async () => {
    // Given
    probeResult = { up: false };
    // When
    const run = await runRouter(["status", "--json"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.out.join("\n"))).toMatchObject({ up: false, startedAt: null });
  });

  it("given a schedule installed, when running start and stop, then it uses kickstart and bootout and warns about the risk of stopping", async () => {
    // Given
    await runRouter(["install"]);
    commands.calls.length = 0;
    // When
    await runRouter(["start"]);
    const stop = await runRouter(["stop"]);
    // Then
    expect(commands.verbs()).toEqual(["kickstart", "bootout"]);
    expect(stop.out.join("\n")).toContain("fails to connect");
  });

  it("given no schedule yet, when running start, then it installs it first", async () => {
    // When
    const run = await runRouter(["start"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(commands.verbs()).toEqual(["bootout", "bootstrap"]);
  });

  it("given a launchctl that refuses kickstart, when running start, then it falls back to installing", async () => {
    // Given
    await runRouter(["install"]);
    commands.calls.length = 0;
    commands.failKickstart = true;
    // When
    await runRouter(["start"]);
    // Then
    expect(commands.verbs()).toEqual(["kickstart", "bootout", "bootstrap"]);
  });

  it("given a launchctl without the router loaded, when running stop, then it says there was nothing to stop", async () => {
    // Given
    commands.failBootout = true;
    // When
    const stop = await runRouter(["stop"]);
    // Then
    expect(stop.out.join("\n")).toContain("nothing to stop");
  });

  it("given a launchctl without the router loaded, when uninstalling, then it says so and still removes the plist", async () => {
    // Given
    await runRouter(["install"]);
    commands.failBootout = true;
    // When
    const run = await runRouter(["uninstall"]);
    // Then
    expect(run.out.join("\n")).toContain("did not have the router loaded");
    await expect(readFile(box.paths.routerLaunchAgentFile, "utf8")).rejects.toThrow();
  });

  it("given nothing installed, when uninstalling, then it says there is nothing to restore", async () => {
    // When
    const run = await runRouter(["uninstall"]);
    // Then
    expect(run.out.join("\n")).toContain("Nothing to restore");
    expect(run.out.join("\n")).toContain("There was no");
  });

  it("given a router that never answers, when starting, then it gives up with a clear message", async () => {
    // Given
    probeResult = { up: false };
    // When
    const run = await runRouter(["start"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("did not answer within 10 s");
  });

  it("given an unexpected failure, when a command runs, then it shows a generic message and exits with code 1", async () => {
    // Given
    const probe = {
      health: async (): Promise<RouterHealth> => {
        throw new Error("unexpected");
      },
    };
    // When
    const run = await runRouter(["status"], { probe });
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("Something unexpected");
  });
});

describe("cca router serve (o que o launchd executa)", () => {
  it("given serve in the foreground, when Claude Code talks to it, then it forwards to Anthropic (fake), writes the state and stops cleanly", async () => {
    // Given
    const anthropic = new FakeHttpService();
    await anthropic.listen();
    anthropic.respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    };
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
    const port = (free.address() as AddressInfo).port;
    await new Promise<void>((resolve) => free.close(() => resolve()));
    await writeFile(box.paths.routerConfigFile, JSON.stringify({ version: 1, port }));
    let stop: () => void = () => undefined;
    const stopWhen = new Promise<void>((resolve) => {
      stop = resolve;
    });
    const out: string[] = [];
    // When
    const serving = runRouter(["serve"], {
      stopWhen,
      serveOverrides: { anthropicBaseUrl: `http://127.0.0.1:${anthropic.port}` },
    }).then((result) => {
      out.push(...result.out);
    });
    let reply: Awaited<ReturnType<typeof send>> | null = null;
    for (let attempt = 0; attempt < 40 && reply === null; attempt += 1) {
      try {
        reply = await send(port, {
          method: "POST",
          path: "/v1/messages",
          headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${CLIENT_TOKEN}` },
          body: messagesBody("hi"),
        });
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    stop();
    await serving;
    // Then
    expect(reply?.status).toBe(200);
    expect(anthropic.seen[0]?.headers.authorization).toBe(`Bearer ${CLIENT_TOKEN}`);
    expect(out.join("\n")).toContain(`router up on 127.0.0.1:${port}`);
    expect(JSON.parse(await readFile(box.paths.routerStateFile, "utf8"))).toMatchObject({ port });
    await anthropic.close();
  });

  it("given a busy port, when serve starts, then it says the port is in use and how to change it", async () => {
    // Given
    const taken = createServer();
    await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
    const port = (taken.address() as AddressInfo).port;
    await writeFile(box.paths.routerConfigFile, JSON.stringify({ version: 1, port }));
    // When
    const run = await runRouter(["serve"], { stopWhen: Promise.resolve() });
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("already in use");
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  });

  it("given a hand-built plist, when it includes variables, then it holds only paths and cca variables (no token)", () => {
    // Given / When
    const plist = buildRouterPlist({
      nodePath: "/n",
      mainScript: "/m.js",
      logFile: "/l.log",
      pathDirs: ["/usr/bin"],
      extraEnv: { CCA_HOME: "/h" },
    });
    // Then
    expect(plist).toContain("<key>CCA_HOME</key>");
    expect(plist).not.toMatch(/token|sk-ant/iu);
  });
});

describe("cca router serve: the upstream override (tests only)", () => {
  it("given CCA_ROUTER_UPSTREAM_URL on a loopback host, when resolving, then it is used; otherwise Anthropic is the fixed destination", () => {
    expect(resolveUpstreamUrl({})).toBe("https://api.anthropic.com");
    expect(resolveUpstreamUrl({ CCA_ROUTER_UPSTREAM_URL: "" })).toBe("https://api.anthropic.com");
    expect(resolveUpstreamUrl({ CCA_ROUTER_UPSTREAM_URL: "http://127.0.0.1:9" })).toBe("http://127.0.0.1:9");
    expect(resolveUpstreamUrl({ CCA_ROUTER_UPSTREAM_URL: "http://localhost:9" })).toBe("http://localhost:9");
    expect(resolveUpstreamUrl({ CCA_ROUTER_UPSTREAM_URL: "http://[::1]:9" })).toBe("http://[::1]:9");
  });

  it("given CCA_ROUTER_UPSTREAM_URL that is not loopback, not http or not a URL, when resolving, then it is refused so credentials cannot leave the machine", () => {
    for (const value of [
      "https://evil.example",
      "http://evil.example",
      "http://192.168.1.5:9",
      "https://127.0.0.1:9",
      "nope",
    ]) {
      expect(() => resolveUpstreamUrl({ CCA_ROUTER_UPSTREAM_URL: value })).toThrow(
        /CCA_ROUTER_UPSTREAM_URL/u,
      );
    }
  });

  it("given an invalid override in the environment, when serve starts, then it refuses before listening", async () => {
    // When
    const run = await runRouter(["serve"], {
      env: { ...env(), CCA_ROUTER_UPSTREAM_URL: "https://evil.example" },
      stopWhen: Promise.resolve(),
    });
    // Then
    expect(run.exitCode).toBe(1);
    expect(run.err.join("\n")).toContain("CCA_ROUTER_UPSTREAM_URL");
  });

  it("given the override in the environment, when installing, then the launchd plist does not carry it", async () => {
    // When
    await runRouter(["install"], { env: { ...env(), CCA_ROUTER_UPSTREAM_URL: "http://127.0.0.1:9" } });
    // Then
    expect(await readFile(box.paths.routerLaunchAgentFile, "utf8")).not.toContain("CCA_ROUTER_UPSTREAM_URL");
  });
});

describe("cca router install / uninstall --json", () => {
  it("given a working install, when --json, then it prints {version, ok, messages} and uninstall does the same", async () => {
    // Given
    await writeFile(settingsFile, JSON.stringify({ env: { FOO: "bar" } }));
    // When
    const installed = await runRouter(["install", "--json"]);
    const removed = await runRouter(["uninstall", "--json"]);
    // Then
    expect(installed.exitCode).toBe(0);
    const payload = JSON.parse(installed.out.join("")) as { ok: boolean; messages: string[] };
    expect(payload.ok).toBe(true);
    expect(payload.messages).toContain("Router is up.");
    expect(JSON.parse(removed.out.join(""))).toMatchObject({ version: 1, ok: true });
  });

  it("given a router that does not come up, when installing with --json, then it is an error envelope and settings are untouched", async () => {
    // Given
    await writeFile(settingsFile, JSON.stringify({ env: { FOO: "bar" } }));
    probeResult = { up: false };
    // When
    const run = await runRouter(["install", "--json"]);
    // Then
    expect(run.exitCode).toBe(1);
    expect(JSON.parse(run.out.join("")).error.code).toBeDefined();
    expect(await readSettings()).toEqual({ env: { FOO: "bar" } });
  });
});
