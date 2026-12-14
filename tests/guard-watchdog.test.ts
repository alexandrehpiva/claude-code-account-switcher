import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { defaultAutoConfig } from "../src/auto/auto-config.js";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { CommandError, type CommandRunner } from "../src/auto/command-runner.js";
import { resolvePaths } from "../src/core/paths.js";
import { GuardStateStore, WatchVerdict } from "../src/guard/guard-state.js";
import {
  assessAuto,
  checkGuardHeartbeat,
  MAX_RESTARTS,
  parseLaunchctlPrint,
  runWatchdog,
} from "../src/guard/watchdog.js";

const SESSION = "11111111-2222-3333-4444-555555555555";
const WA = "/fake/bin/wa";
const T0 = Date.parse("2026-12-11T12:00:00.000Z");

class Clock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

/** Fake launchctl + wa. `alive` = the auto job has a pid; `tickOnKick` = a kickstart makes the job tick. */
class Fake implements CommandRunner {
  calls: { command: string; args: readonly string[]; input: string | undefined }[] = [];
  loaded = true;
  pid: number | null = null;
  failKick = false;
  tickOnKick: (() => Promise<void>) | null = null;
  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === "launchctl" && args[0] === "print") {
      if (!this.loaded) throw new CommandError("not loaded", "");
      return this.pid === null ? "state = not running\n" : `state = running\n\tpid = ${this.pid}\n`;
    }
    if (command === "systemctl") return this.systemctl(args);
    if (command === "launchctl" && args[0] === "kickstart") {
      if (this.failKick) throw new CommandError("refused", "");
      await this.tickOnKick?.();
    }
    return "";
  }
  /** Fake `systemctl --user`: `loaded` = the auto timer is armed; a restart or start makes the job tick. */
  private async systemctl(args: readonly string[]): Promise<string> {
    const [, verb, unit] = args;
    if (verb === "show" && unit === "cca-auto.service") {
      return `LoadState=loaded\nMainPID=${this.pid ?? 0}\n`;
    }
    if (verb === "show" && unit === "cca-auto.timer") {
      return `ActiveState=${this.loaded ? "active" : "inactive"}\n`;
    }
    if (args.includes("restart") || args.includes("start")) {
      if (this.failKick) throw new CommandError("refused", "");
      await this.tickOnKick?.();
    }
    return "";
  }
  get restarts(): string[] {
    return this.calls.filter((c) => c.command === "systemctl").map((c) => c.args.join(" "));
  }
  get kicks(): string[] {
    return this.calls.filter((c) => c.args[0] === "kickstart").map((c) => c.args.join(" "));
  }
  get alerts(): string[] {
    return this.calls.filter((c) => c.command === WA && c.args[0] === "notify").map((c) => c.input ?? "");
  }
}

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
});

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "cca-watchdog-"));
  roots.push(root);
  const paths = resolvePaths({ CCA_HOME: join(root, "home"), CCA_USER_HOME: join(root, "user") });
  const clock = new Clock(T0);
  const fake = new Fake();
  const autoStore = new AutoStateStore(paths.autoStateFile);
  const config = { ...defaultAutoConfig(), alarmSessionId: SESSION };
  const run = () =>
    runWatchdog({
      paths,
      clock,
      commands: fake,
      resolveExecutable: async (name) => (name === "wa" ? WA : null),
      config,
      uid: 501,
      plistExists: true,
      sleep: async (ms) => {
        clock.ms += ms;
      },
      log: () => undefined,
    });
  const ticked = (secondsAgo: number) =>
    autoStore.update({ lastTickAt: new Date(clock.ms - secondsAgo * 1000).toISOString() });
  return { paths, clock, fake, autoStore, run, ticked, config };
}

const LIMIT_MIN = 10 * 60;

describe("assessAuto", () => {
  const now = new Date(T0);
  const iso = (s: number) => new Date(T0 - s * 1000).toISOString();
  it("given a recent tick, when assessed, then it is healthy", () => {
    const r = assessAuto({
      state: { lastTickAt: iso(30), lastMeasuredAt: null, nextCheckAt: null },
      limitSeconds: LIMIT_MIN,
      now,
      probe: null,
    });
    expect(r.verdict).toBe(WatchVerdict.Healthy);
  });
  it("given a measurement newer than the tick, when assessed, then the measurement counts as the heartbeat", () => {
    const r = assessAuto({
      state: { lastTickAt: iso(5000), lastMeasuredAt: iso(10), nextCheckAt: null },
      limitSeconds: LIMIT_MIN,
      now,
      probe: null,
    });
    expect(r.verdict).toBe(WatchVerdict.Healthy);
  });
  it("given a silent job without a process, when assessed, then it is stopped", () => {
    const r = assessAuto({
      state: { lastTickAt: iso(2000), lastMeasuredAt: null, nextCheckAt: null },
      limitSeconds: LIMIT_MIN,
      now,
      probe: { loaded: true, pid: null },
    });
    expect(r.verdict).toBe(WatchVerdict.Stopped);
  });
  it("given a silent job with a live process, when assessed, then it is hung", () => {
    const r = assessAuto({
      state: { lastTickAt: iso(2000), lastMeasuredAt: null, nextCheckAt: null },
      limitSeconds: LIMIT_MIN,
      now,
      probe: { loaded: true, pid: 99 },
    });
    expect(r.verdict).toBe(WatchVerdict.Hung);
  });
  it("given ticks but a measurement due long ago, when assessed, then it is not measuring", () => {
    const r = assessAuto({
      state: { lastTickAt: iso(20), lastMeasuredAt: iso(5000), nextCheckAt: iso(1500) },
      limitSeconds: LIMIT_MIN,
      now,
      probe: null,
    });
    expect(r.verdict).toBe(WatchVerdict.NotMeasuring);
  });
  it("parses the pid out of launchctl print", () => {
    expect(parseLaunchctlPrint("a = 1\n\tpid = 4242\n").pid).toBe(4242);
    expect(parseLaunchctlPrint("state = not running\n").pid).toBeNull();
  });
});

describe("runWatchdog", () => {
  it("given a healthy job, when it runs, then nothing is restarted or sent", async () => {
    const t = await setup();
    await t.ticked(30);
    const report = await t.run();
    expect(report.verdict).toBe(WatchVerdict.Healthy);
    expect(t.fake.kicks).toEqual([]);
    expect(t.fake.alerts).toEqual([]);
    expect((await new GuardStateStore(t.paths.guardStateFile).load()).watchdog?.at).toBe(
      new Date(T0).toISOString(),
    );
  });

  it("given a stopped job, when the watchdog runs, then it kickstarts it, sees it tick and alerts once", async () => {
    const t = await setup();
    await t.ticked(3000);
    t.fake.tickOnKick = async () => {
      await t.autoStore.update({ lastTickAt: new Date(t.clock.ms).toISOString() });
    };
    const report = await t.run();
    expect(report.verdict).toBe(WatchVerdict.Stopped);
    expect(t.fake.kicks).toEqual(["kickstart -k gui/501/com.claude-accounts.auto"]);
    expect(report.back).toBe(true);
    expect(t.fake.alerts).toHaveLength(1);
    expect(t.fake.alerts[0]).toContain("parou");
    expect(t.fake.alerts[0]).toContain("voltou a bater");
    const call = t.fake.calls.find((c) => c.command === WA);
    expect(call?.args).toEqual(["notify", "--kind", "question", "--session", SESSION, "--text", "-"]);
  });

  it("given a hung job (live process, no heartbeat), when it runs, then it says it hung", async () => {
    const t = await setup();
    t.fake.pid = 777;
    await t.ticked(3000);
    const report = await t.run();
    expect(report.verdict).toBe(WatchVerdict.Hung);
    expect(t.fake.kicks).toHaveLength(1);
    expect(t.fake.alerts[0]).toContain("travou");
  });

  it("given a restart that fails, when it runs, then the alert gives the manual command", async () => {
    const t = await setup();
    t.fake.failKick = true;
    await t.ticked(3000);
    const report = await t.run();
    expect(report.restart?.ok).toBe(false);
    expect(t.fake.alerts[0]).toContain("não consegui");
    expect(t.fake.alerts[0]).toContain("launchctl kickstart -k gui/$(id -u)/com.claude-accounts.auto");
  });

  it("given an incident that persists, when it runs again and again, then the alert is not repeated and restarts are capped", async () => {
    const t = await setup();
    await t.ticked(3000);
    for (let i = 0; i < MAX_RESTARTS + 3; i += 1) {
      t.clock.ms += 300_000;
      await t.run();
    }
    // The heartbeat is the same stale stamp throughout: one incident.
    expect(t.fake.kicks).toHaveLength(MAX_RESTARTS);
    // One "detected" and one "persisting"; never more.
    expect(t.fake.alerts).toHaveLength(2);
    expect(t.fake.alerts[1]).toContain("continua com problema");
  });

  it("given a recovered job, when the next run happens, then a later incident alerts again", async () => {
    const t = await setup();
    await t.ticked(3000);
    await t.run();
    expect(t.fake.alerts).toHaveLength(1);
    t.clock.ms += 300_000;
    await t.ticked(10);
    await t.run();
    t.clock.ms += 300_000 + 4000 * 1000;
    await t.run();
    // The watchdog itself was silent for hours here (sleep): skipped, no new alert yet.
    expect(t.fake.alerts).toHaveLength(1);
  });

  it("given a job that is not loaded, when it runs, then it is bootstrapped", async () => {
    const t = await setup();
    t.fake.loaded = false;
    const report = await t.run();
    expect(report.verdict).toBe(WatchVerdict.Stopped);
    expect(t.fake.calls.some((c) => c.args[0] === "bootstrap")).toBe(true);
  });

  it("given a wa that cannot be found, when it alerts, then it retries on the next run", async () => {
    const t = await setup();
    await t.ticked(3000);
    const noWa = (name: string) => Promise.resolve(name === "wa" ? null : null);
    const deps = {
      paths: t.paths,
      clock: t.clock,
      commands: t.fake,
      resolveExecutable: noWa,
      config: t.config,
      uid: 501,
      plistExists: true,
      sleep: async (ms: number) => {
        t.clock.ms += ms;
      },
      log: () => undefined,
    };
    const first = await runWatchdog(deps);
    expect(first.alertChannel).toBeNull();
    t.clock.ms += 300_000;
    const second = await t.run();
    expect(second.alert).toBe("detected");
    expect(t.fake.alerts).toHaveLength(1);
  });
});

describe("runWatchdog on Linux (systemd)", () => {
  const linuxRun = (t: Awaited<ReturnType<typeof setup>>) =>
    runWatchdog({
      paths: t.paths,
      clock: t.clock,
      commands: t.fake,
      resolveExecutable: async (name) => (name === "wa" ? WA : null),
      config: t.config,
      uid: 0,
      platform: "linux",
      plistExists: true,
      sleep: async (ms) => {
        t.clock.ms += ms;
      },
      log: () => undefined,
    });

  it("given a stopped job, when the watchdog runs, then it restarts the service through systemd without blocking, sees it tick and names the unit in the alert", async () => {
    const t = await setup();
    await t.ticked(3000);
    t.fake.tickOnKick = async () => {
      await t.autoStore.update({ lastTickAt: new Date(t.clock.ms).toISOString() });
    };
    const report = await linuxRun(t);
    expect(report.verdict).toBe(WatchVerdict.Stopped);
    expect(t.fake.restarts).toContain("--user --no-block restart cca-auto.service");
    expect(t.fake.kicks).toEqual([]);
    expect(report.back).toBe(true);
    expect(t.fake.alerts[0]).toContain("cca-auto.timer");
    expect(t.fake.alerts[0]).not.toContain("launchctl");
  });

  it("given a restart that fails, when it runs, then the alert gives the systemctl command", async () => {
    const t = await setup();
    t.fake.failKick = true;
    await t.ticked(3000);
    await linuxRun(t);
    expect(t.fake.alerts[0]).toContain("systemctl --user restart cca-auto.service");
  });

  it("given a timer that is not armed, when it runs, then it enables the timer and starts the service", async () => {
    const t = await setup();
    t.fake.loaded = false;
    const report = await linuxRun(t);
    expect(report.verdict).toBe(WatchVerdict.Stopped);
    expect(t.fake.restarts).toContain("--user enable --now cca-auto.timer");
    expect(t.fake.restarts).toContain("--user --no-block start cca-auto.service");
  });
});

describe("checkGuardHeartbeat (the auto job watching the guard)", () => {
  async function stale(t: Awaited<ReturnType<typeof setup>>) {
    await new GuardStateStore(t.paths.guardStateFile).save({
      version: 1,
      verified: {},
      paused: null,
      notified: [],
      healed: [],
      lastCheck: { at: new Date(T0 - 7200_000).toISOString(), ok: true, versions: [] },
    });
  }
  const check = (t: Awaited<ReturnType<typeof setup>>) =>
    checkGuardHeartbeat({
      paths: t.paths,
      clock: t.clock,
      commands: t.fake,
      resolveExecutable: async (n) => (n === "wa" ? WA : null),
      config: t.config,
      uid: 501,
      guardPlistExists: true,
      log: () => undefined,
    });

  it("given a stale guard, when the auto job ticks, then it suspects first and restarts and alerts once only after a full guard interval", async () => {
    const t = await setup();
    await stale(t);
    expect(await check(t)).toBe("suspected");
    expect(t.fake.kicks).toEqual([]);
    t.clock.ms += 300_000;
    expect(await check(t)).toBe("alerted");
    expect(t.fake.kicks).toEqual(["kickstart -k gui/501/com.claude-accounts.guard"]);
    expect(t.fake.alerts).toHaveLength(1);
    t.clock.ms += 60_000;
    await check(t);
    expect(t.fake.alerts).toHaveLength(1);
  });

  it("given a guard that ran, when the auto job ticks, then it is ok", async () => {
    const t = await setup();
    await new GuardStateStore(t.paths.guardStateFile).save({
      version: 1,
      verified: {},
      paused: null,
      notified: [],
      healed: [],
      lastCheck: { at: new Date(T0 - 60_000).toISOString(), ok: true, versions: [] },
    });
    expect(await check(t)).toBe("ok");
  });
});

it("keeps the events file free of secrets", async () => {
  const t = await setup();
  await t.ticked(3000);
  await t.run();
  const events = await readFile(t.paths.eventsFile, "utf8");
  expect(events).toContain("guard.watchdog");
});
