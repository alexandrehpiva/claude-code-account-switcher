import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { AutoConfigStore, autoConfigSchema } from "../src/auto/auto-config.js";
import { registerNotifyCommands } from "../src/cli/notify-commands.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import { AlarmChannel, raiseAlarm } from "../src/notify/alarm.js";
import { alarmRouteOf } from "../src/notify/alarm-route.js";
import { createNotifier } from "../src/notify/create-notifier.js";
import { NotifyChannel, type NotifyCommandRunner } from "../src/notify/notifier.js";
import { OsPlatform } from "../src/notify/os-platform.js";
import { NotifyKind, resolveNotifySettings } from "../src/notify/settings.js";
import { describeNotifyConfig, PlannedChannel, readNotifyStatus } from "../src/notify/status.js";
import { ForbiddenRunner } from "./integration-support.js";
import { GUI_ENV, osDeps } from "./notify-os-support.js";

const WA = "/opt/wa/bin/wa";
const HELP = "Usage: wa notify\n  --source <label>\n";
const BASE = { version: 1, enabled: true, unattended: true, authorizedBy: "test", authorizedAt: null };

/** Scripted `wa` and custom command; the desktop channel has its own fake. */
class FakeRunner implements NotifyCommandRunner {
  readonly calls: { command: string; args: readonly string[]; input: string | undefined }[] = [];
  waConnected = true;
  customFails = false;
  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === WA) {
      if (args[0] === "--version") return "wa 1";
      if (args[0] === "status")
        return this.waConnected ? '{"state":"connected"}' : '{"state":"disconnected"}';
      if (args[0] === "notify" && args[1] === "--help") return HELP;
      return "";
    }
    if (this.customFails) throw new Error("custom failed");
    return "";
  }
  get waSends(): number {
    return this.calls.filter(
      (call) => call.command === WA && call.args[0] === "notify" && call.args[1] === "--kind",
    ).length;
  }
}

function chain(options: {
  wa?: boolean;
  connected?: boolean;
  os?: boolean;
  notify?: object | null;
  customCommand?: string[];
}) {
  const runner = new FakeRunner();
  runner.waConnected = options.connected ?? true;
  const { deps, runner: osRunner } = osDeps(OsPlatform.Macos, ["osascript"]);
  const log: string[] = [];
  const terminal: string[] = [];
  const settings = resolveNotifySettings(
    options.notify === undefined
      ? options.customCommand === undefined
        ? null
        : { command: options.customCommand }
      : (options.notify as never),
  );
  const notifier = createNotifier({
    runner,
    settings,
    resolveExecutable: async (name) => (name === "wa" && options.wa !== false ? WA : null),
    ...(options.os === false ? {} : { os: deps }),
    writeTerminal: (text) => terminal.push(text),
    log: (line) => log.push(line),
  });
  return { notifier, runner, osRunner, log, terminal };
}

describe("notify block of auto.json", () => {
  it("given the new fields, when parsed, then they are kept and an old command-only block is unchanged", () => {
    // Given
    const notify = { command: ["x"], channel: "os", kinds: { swap: false }, dialogTimeoutSeconds: 30 };
    // When
    const config = autoConfigSchema.parse({ ...BASE, notify });
    // Then
    expect(config.notify).toEqual(notify);
    expect(autoConfigSchema.parse({ ...BASE, notify: {} }).notify).toEqual({});
  });

  it.each([
    ["an unknown channel", { channel: "sms" }],
    ["an unknown kind", { kinds: { wake: false } }],
    ["a timeout of 1 s", { dialogTimeoutSeconds: 1 }],
    ["a timeout of an hour", { dialogTimeoutSeconds: 3600 }],
  ])("given %s, when parsed, then it is rejected", (_name, notify) => {
    // Given / When / Then
    expect(autoConfigSchema.safeParse({ ...BASE, notify }).success).toBe(false);
  });

  it("given no block, when resolved, then it is automatic, every kind on, 60 s dialog", () => {
    // Given / When
    const settings = resolveNotifySettings(null);
    // Then
    expect(settings).toMatchObject({ command: null, channel: "auto", dialogTimeoutSeconds: 60 });
    expect(Object.values(settings.kinds)).toEqual([true, true, true, true]);
  });

  it("given a default config, when described, then the first line keeps its old wording", () => {
    // Given / When
    const lines = describeNotifyConfig(null);
    // Then
    expect(lines[0]).toBe("WhatsApp Agent Assistant when it is installed, fallback terminal/log");
    expect(lines[1]).toContain("channel auto");
  });
});

describe("notifier chain", () => {
  it("given wa ready and a desktop, when it sends, then WhatsApp is used and the desktop is not touched", async () => {
    // Given
    const { notifier, runner, osRunner } = chain({});
    // When
    const channel = await notifier.send("hello");
    // Then
    expect(channel).toBe(NotifyChannel.WhatsApp);
    expect(runner.waSends).toBe(1);
    expect(osRunner.calls).toHaveLength(0);
  });

  it.each([
    ["not installed", { wa: false }],
    ["not connected", { connected: false }],
  ])(
    "given wa %s and a desktop, when it sends, then the desktop notification is used",
    async (_name, options) => {
      // Given
      const { notifier, osRunner, terminal } = chain(options);
      // When
      const channel = await notifier.send("hello");
      // Then
      expect(channel).toBe(NotifyChannel.Os);
      expect(osRunner.calls).toHaveLength(1);
      expect(terminal).toEqual([]);
    },
  );

  it("given no wa and a desktop that fails, when it sends, then the terminal/log fallback shows it", async () => {
    // Given
    const { notifier, osRunner, log, terminal } = chain({ wa: false });
    osRunner.fallback = { stdout: "", exitCode: 1, timedOut: false };
    // When
    const channel = await notifier.send("hello");
    // Then
    expect(channel).toBe(NotifyChannel.Fallback);
    expect(terminal).toEqual(["hello"]);
    expect(log[0]).toContain("hello");
  });

  it("given no wa and no desktop channel at all, when it sends, then the fallback is used as before", async () => {
    // Given
    const { notifier } = chain({ wa: false, os: false });
    // When / Then
    expect(await notifier.send("hello")).toBe(NotifyChannel.Fallback);
  });

  it("given a custom command, wa and a desktop, when it sends, then only the command runs", async () => {
    // Given
    const { notifier, runner, osRunner } = chain({ customCommand: ["my-notifier"] });
    // When
    const channel = await notifier.send("hello");
    // Then
    expect(channel).toBe(NotifyChannel.Command);
    expect(runner.waSends).toBe(0);
    expect(osRunner.calls).toHaveLength(0);
  });

  it("given a failing custom command, when it sends, then it throws and the desktop is not used", async () => {
    // Given
    const { notifier, runner, osRunner } = chain({ customCommand: ["my-notifier"] });
    runner.customFails = true;
    // When / Then
    await expect(notifier.send("hello")).rejects.toThrow();
    expect(osRunner.calls).toHaveLength(0);
  });

  it("given channel os and wa ready, when it sends, then wa is skipped", async () => {
    // Given
    const { notifier, runner } = chain({ notify: { channel: "os" } });
    // When
    const channel = await notifier.send("hello");
    // Then
    expect(channel).toBe(NotifyChannel.Os);
    expect(runner.calls).toHaveLength(0);
  });

  it("given channel whatsapp and wa missing, when it sends, then it does not use the desktop", async () => {
    // Given
    const { notifier, osRunner } = chain({ wa: false, notify: { channel: "whatsapp" } });
    // When / Then
    expect(await notifier.send("hello")).toBe(NotifyChannel.Fallback);
    expect(osRunner.calls).toHaveLength(0);
  });

  it("given channel none, when it sends, then only the terminal/log shows it", async () => {
    // Given
    const { notifier, runner, osRunner, terminal } = chain({ notify: { channel: "none" } });
    // When / Then
    expect(await notifier.send("hello")).toBe(NotifyChannel.Fallback);
    expect(runner.calls).toHaveLength(0);
    expect(osRunner.calls).toHaveLength(0);
    expect(terminal).toEqual(["hello"]);
  });

  it("given an explicit channel and a command left in the file, when it sends, then the channel wins", async () => {
    // Given
    const { notifier, osRunner } = chain({ wa: false, notify: { command: ["my-notifier"], channel: "os" } });
    // When / Then
    expect(await notifier.send("hello")).toBe(NotifyChannel.Os);
    expect(osRunner.calls).toHaveLength(1);
  });

  it("given a kind turned off, when it sends that kind, then nothing is sent, the log says so and the channel is fallback", async () => {
    // Given
    const { notifier, runner, osRunner, log, terminal } = chain({ notify: { kinds: { refusal: false } } });
    // When
    const muted = await notifier.send("refused", NotifyKind.Refusal);
    const other = await notifier.send("swapped", NotifyKind.Swap);
    // Then
    expect(muted).toBe(NotifyChannel.Fallback);
    expect(other).toBe(NotifyChannel.WhatsApp);
    expect(runner.waSends).toBe(1);
    expect(osRunner.calls).toHaveLength(0);
    expect(terminal).toEqual([]);
    expect(log[0]).toContain("refusal messages are turned off");
  });

  it("given a message without a kind, when its kind is off, then it still goes out (kind is opt-in)", async () => {
    // Given
    const { notifier } = chain({ notify: { kinds: { swap: false } } });
    // When / Then
    expect(await notifier.send("hello")).toBe(NotifyChannel.WhatsApp);
  });
});

describe("alarm route", () => {
  const { deps } = osDeps(OsPlatform.Macos, ["osascript"]);

  it("given wa missing and a desktop, when an alarm is raised, then the desktop shows it and the alarm counts as delivered", async () => {
    // Given
    const { deps: os, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    // When
    const channel = await raiseAlarm({
      runner: new FakeRunner(),
      sessionId: null,
      text: "ALARM",
      route: alarmRouteOf(null, os),
    });
    // Then
    expect(channel).toBe(AlarmChannel.Os);
    expect(runner.calls[0]?.args.at(-1)).toBe("ALARM");
  });

  it("given wa ready, when an alarm is raised with a session, then wa takes it as before and the desktop is not used", async () => {
    // Given
    const { deps: os, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    const fake = new FakeRunner();
    // When
    const channel = await raiseAlarm({
      runner: fake,
      resolveExecutable: async () => WA,
      sessionId: "s-1",
      text: "ALARM",
      route: alarmRouteOf(null, os),
    });
    // Then
    expect(channel).toBe(AlarmChannel.Session);
    expect(runner.calls).toHaveLength(0);
  });

  it("given no route, when wa is missing, then the result is null as before", async () => {
    // Given / When
    const channel = await raiseAlarm({ runner: new FakeRunner(), sessionId: null, text: "ALARM" });
    // Then
    expect(channel).toBeNull();
  });

  it("given alarms turned off, when raised, then nothing is sent and it counts as handled", async () => {
    // Given
    const route = alarmRouteOf({ kinds: { alarm: false } }, deps);
    // When
    const channel = await raiseAlarm({
      runner: new FakeRunner(),
      sessionId: null,
      text: "ALARM",
      route,
    });
    // Then
    expect(channel).toBe(AlarmChannel.Muted);
  });

  it("given channel os, when raised with wa installed, then wa is not called", async () => {
    // Given
    const fake = new FakeRunner();
    // When
    const channel = await raiseAlarm({
      runner: fake,
      resolveExecutable: async () => WA,
      sessionId: "s-1",
      text: "ALARM",
      route: alarmRouteOf({ channel: "os" }, deps),
    });
    // Then
    expect(channel).toBe(AlarmChannel.Os);
    expect(fake.calls).toHaveLength(0);
  });

  it("given a failing desktop, when raised, then the result is null so the alarm is retried", async () => {
    // Given
    const { deps: os, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    runner.fallback = { stdout: "", exitCode: 1, timedOut: false };
    // When
    const channel = await raiseAlarm({
      runner: new FakeRunner(),
      sessionId: null,
      text: "ALARM",
      route: alarmRouteOf(null, os),
    });
    // Then
    expect(channel).toBeNull();
  });
});

describe("notify status", () => {
  it.each([
    ["wa ready", { wa: true, connected: true, expected: PlannedChannel.WhatsApp }],
    ["wa disconnected", { wa: true, connected: false, expected: PlannedChannel.Os }],
    ["no wa", { wa: false, connected: false, expected: PlannedChannel.Os }],
  ])(
    "given %s on macOS, when read, then the next message would take the expected channel",
    async (_name, c) => {
      // Given
      const runner = new FakeRunner();
      runner.waConnected = c.connected;
      const { deps } = osDeps(OsPlatform.Macos, ["osascript"]);
      // When
      const status = await readNotifyStatus({
        config: null,
        runner,
        resolveExecutable: async (name) => (name === "wa" && c.wa ? WA : null),
        os: deps,
      });
      // Then
      expect(status.wouldUse).toBe(c.expected);
    },
  );

  it("given Linux with neither wa nor notify-send, when read, then it would use the fallback and says what is missing", async () => {
    // Given
    const { deps } = osDeps(OsPlatform.Linux, []);
    // When
    const status = await readNotifyStatus({ config: null, runner: new FakeRunner(), os: deps });
    // Then
    expect(status.wouldUse).toBe(PlannedChannel.Fallback);
    expect(status.os?.notification.detail).toContain("notify-send");
  });
});

describe("cca notify (CLI)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
  });

  async function cli(notify: object | null, platform = OsPlatform.Macos, programs: string[] = ["osascript"]) {
    const root = await mkdtemp(join(tmpdir(), "cca-notify-"));
    roots.push(root);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    if (notify !== null) {
      await new AutoConfigStore(join(home, "auto.json")).save(autoConfigSchema.parse({ ...BASE, notify }));
    }
    const { deps, runner } = osDeps(platform, programs, GUI_ENV);
    const out: string[] = [];
    const err: string[] = [];
    const command = new Command();
    command.exitOverride();
    registerNotifyCommands(command, {
      env: { CCA_HOME: home, CCA_USER_HOME: root, CCA_KEYCHAIN: "file" } as never,
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      os: deps,
      commandRunner: new FakeRunner(),
      resolveExecutable: async () => null,
      writeTerminal: null,
    });
    const run = async (...args: string[]) => {
      await command.parseAsync(["node", "cca", "notify", ...args]);
      return { out: out.join("\n"), err: err.join("\n") };
    };
    return { run, runner };
  }

  it("given macOS and no wa, when running status, then it says the desktop would be used", async () => {
    // Given
    const { run } = await cli(null);
    // When
    const { out } = await run("status");
    // Then
    expect(out).toContain("WhatsApp assistant: not installed (optional)");
    expect(out).toContain("Desktop platform: macos");
    expect(out).toContain("The next message would go through: os");
  });

  it("given status --json, when run, then the result is stable JSON with the planned channel", async () => {
    // Given
    const { run } = await cli({ channel: "os" });
    // When
    const { out } = await run("status", "--json");
    // Then
    expect(JSON.parse(out)).toMatchObject({ version: 1, wouldUse: "os", whatsapp: "skipped" });
  });

  it("given macOS, when running test, then one harmless notification is sent through the desktop and no dialog is shown", async () => {
    // Given
    const { run, runner } = await cli(null);
    // When
    const { out } = await run("test");
    // Then
    expect(out).toContain("Test message handled by: os");
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.args.at(-1)).toBe(
      "cca notification test: if you can read this, this channel works. Nothing was swapped.",
    );
  });

  it("given a desktop that fails, when running test, then it names the planned channel and how to check it", async () => {
    // Given
    const { run, runner } = await cli(null);
    runner.answer("/fake/bin/osascript", { exitCode: 1 });
    // When
    const { out } = await run("test");
    // Then
    expect(out).toContain("Test message handled by: fallback (the planned channel os did not deliver it");
  });

  it("given test --ask, when the owner presses Yes, then the answer is printed", async () => {
    // Given
    const { run, runner } = await cli(null);
    runner.answer("/fake/bin/osascript", { stdout: "ANSWER Yes\n" });
    // When
    const { out } = await run("test", "--ask");
    // Then
    expect(out).toContain("Dialog: you pressed Yes.");
  });

  it("given ask with two buttons, when the dialog times out, then it prints no answer", async () => {
    // Given
    const { run, runner } = await cli({ dialogTimeoutSeconds: 10 });
    runner.answer("/fake/bin/osascript", { stdout: "TIMEOUT\n" });
    // When
    const { out } = await run("ask", "Swap now?", "--button", "Swap", "--button", "Wait", "--timeout", "999");
    // Then
    expect(out).toContain("no answer (timeout");
    expect(runner.calls[0]?.args.slice(-5)).toEqual(["cca", "Swap now?", "10", "Swap", "Wait"]);
  });

  it("given channel whatsapp, when asking, then no dialog is shown", async () => {
    // Given
    const { run, runner } = await cli({ channel: "whatsapp" });
    // When
    const { out } = await run("ask", "Swap now?", "--button", "Swap");
    // Then
    expect(out).toContain("no answer (unavailable");
    expect(runner.calls).toHaveLength(0);
  });
});

describe("mcp cca_ask_owner", () => {
  async function tools(ask: boolean, notify: object | null = null) {
    const root = await mkdtemp(join(tmpdir(), "cca-mcp-ask-"));
    const file = join(root, "auto.json");
    if (notify !== null) await new AutoConfigStore(file).save(autoConfigSchema.parse({ ...BASE, notify }));
    const asked: unknown[] = [];
    const list = createCcaTools({
      paths: { autoConfigFile: file } as never,
      swapper: {} as never,
      clock: { now: () => new Date("2026-12-14T10:00:00Z") },
      meterRunner: new ForbiddenRunner(),
      claudeCommand: "claude",
      timeZone: "UTC",
      configStore: new AutoConfigStore(file),
      notifier: { send: async () => NotifyChannel.Fallback },
      ...(ask
        ? {
            ask: async (request) => {
              asked.push(request);
              return {
                status: "answered" as const,
                answer: request.buttons[0] ?? null,
                index: 0,
                detail: null,
              };
            },
          }
        : {}),
    });
    return { list, asked, root };
  }

  it("given no desktop channel, when the tools are listed, then cca_ask_owner is not offered", async () => {
    // Given / When
    const { list, root } = await tools(false);
    // Then
    expect(list.map((tool) => tool.name)).toEqual([
      "cca_status",
      "cca_recommend",
      "cca_swap",
      "cca_undo",
      "cca_setting",
    ]);
    await rm(root, { recursive: true, force: true });
  });

  it("given a desktop channel, when an agent asks, then the dialog shows who asked, caps the timeout and returns the button", async () => {
    // Given
    const { list, asked, root } = await tools(true, { dialogTimeoutSeconds: 20 });
    const tool = list.find((candidate) => candidate.name === "cca_ask_owner");
    // When
    const result = await tool?.run({
      requestedBy: "agent-1",
      question: "Go on?",
      buttons: ["Yes", "No"],
      timeoutSeconds: 500,
    });
    // Then
    expect(JSON.parse(result?.text ?? "{}")).toMatchObject({ status: "answered", answer: "Yes" });
    expect(asked).toEqual([{ text: "agent-1 asks:\nGo on?", buttons: ["Yes", "No"], timeoutSeconds: 20 }]);
    await rm(root, { recursive: true, force: true });
  });

  it("given the sixth question in ten minutes, when asked, then it is refused so a loop cannot flood the desktop", async () => {
    // Given
    const { list, root } = await tools(true);
    const tool = list.find((candidate) => candidate.name === "cca_ask_owner");
    const args = { requestedBy: "agent-1", question: "Go on?", buttons: ["Yes"] };
    // When
    for (let index = 0; index < 5; index += 1) await tool?.run(args);
    const sixth = await tool?.run(args);
    // Then
    expect(JSON.parse(sixth?.text ?? "{}")).toMatchObject({
      status: "unavailable",
      detail: "too many dialogs; try again later",
    });
    await rm(root, { recursive: true, force: true });
  });

  it("given channel none, when an agent asks, then no dialog is shown", async () => {
    // Given
    const { list, asked, root } = await tools(true, { channel: "none" });
    const tool = list.find((candidate) => candidate.name === "cca_ask_owner");
    // When
    const result = await tool?.run({ requestedBy: "agent-1", question: "Go on?", buttons: ["Yes"] });
    // Then
    expect(JSON.parse(result?.text ?? "{}").status).toBe("unavailable");
    expect(asked).toHaveLength(0);
    await rm(root, { recursive: true, force: true });
  });
});
