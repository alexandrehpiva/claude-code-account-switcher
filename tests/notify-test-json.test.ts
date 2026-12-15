import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { AutoConfigStore, autoConfigSchema } from "../src/auto/auto-config.js";
import { registerNotifyCommands } from "../src/cli/notify-commands.js";
import type { NotifyCommandRunner } from "../src/notify/notifier.js";
import { OsPlatform } from "../src/notify/os-platform.js";
import { GUI_ENV, osDeps } from "./notify-os-support.js";

const WA = "/opt/wa/bin/wa";
const PROGRAM = "/opt/hooks/notice-to-hook";
const BASE = { version: 1, enabled: true, unattended: true, authorizedBy: "test", authorizedAt: null };
const TEST_TEXT = "cca notification test: if you can read this, this channel works. Nothing was swapped.";

/** Scripted `wa` and custom program: nothing really runs. */
class FakeRunner implements NotifyCommandRunner {
  readonly calls: { command: string; args: readonly string[]; input: string | undefined }[] = [];
  customFails = false;
  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === WA) {
      if (args[0] === "--version") return "wa 1";
      if (args[0] === "status") return '{"state":"connected"}';
      if (args[0] === "notify" && args[1] === "--help") return "Usage: wa notify\n  --source <label>\n";
      return "";
    }
    if (this.customFails) throw new Error("the program failed with --token=SECRET-VALUE");
    return "";
  }
}

describe("cca notify test --json and status --json for the app", () => {
  const roots: string[] = [];
  afterEach(async () => {
    while (roots.length > 0) await rm(roots.pop() as string, { recursive: true, force: true });
  });

  async function cli(options: { notify?: object | null; wa?: boolean; osFails?: boolean } = {}) {
    const root = await mkdtemp(join(tmpdir(), "cca-notify-json-"));
    roots.push(root);
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    if (options.notify !== undefined && options.notify !== null) {
      await new AutoConfigStore(join(home, "auto.json")).save(
        autoConfigSchema.parse({ ...BASE, notify: options.notify }),
      );
    }
    const { deps, runner: osRunner } = osDeps(OsPlatform.Macos, ["osascript"], GUI_ENV);
    if (options.osFails === true) osRunner.answer("/fake/bin/osascript", { exitCode: 1 });
    const runner = new FakeRunner();
    const out: string[] = [];
    const err: string[] = [];
    let exitCode = 0;
    const command = new Command();
    command.exitOverride();
    registerNotifyCommands(command, {
      env: { CCA_HOME: home, CCA_USER_HOME: root, CCA_KEYCHAIN: "file" } as never,
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      setExitCode: (code) => {
        exitCode = code;
      },
      os: deps,
      commandRunner: runner,
      resolveExecutable: async (name) => (name === "wa" && options.wa === true ? WA : null),
      writeTerminal: null,
    });
    const run = async (...args: string[]) => {
      out.length = 0;
      err.length = 0;
      await command.parseAsync(["node", "cca", "notify", ...args]);
      return { out: out.join("\n"), err: err.join("\n"), exitCode };
    };
    return { run, runner, osRunner };
  }

  it("given WhatsApp ready, when running test --json, then it says whatsapp, delivered, no error, and one JSON object only", async () => {
    // Given
    const { run } = await cli({ wa: true });
    // When
    const result = await run("test", "--json");
    // Then
    expect(JSON.parse(result.out)).toEqual({
      version: 1,
      wouldUse: "whatsapp",
      sentThrough: "whatsapp",
      failed: false,
      delivered: true,
      errorCode: null,
    });
    expect(result.exitCode).toBe(0);
  });

  it("given no WhatsApp and a desktop, when running test --json, then it says os and delivered", async () => {
    // Given
    const { run } = await cli();
    // When
    const result = await run("test", "--json");
    // Then
    expect(JSON.parse(result.out)).toMatchObject({ sentThrough: "os", delivered: true, errorCode: null });
    expect(result.exitCode).toBe(0);
  });

  it("given a custom program, when running test --json, then it receives the harmless text on its standard input and the answer says command", async () => {
    // Given
    const { run, runner } = await cli({ notify: { command: [PROGRAM, "--flag"] }, wa: true });
    // When
    const result = await run("test", "--json");
    // Then
    expect(JSON.parse(result.out)).toMatchObject({
      wouldUse: "command",
      sentThrough: "command",
      delivered: true,
      errorCode: null,
    });
    expect(runner.calls.find((call) => call.command === PROGRAM)).toMatchObject({
      args: ["--flag"],
      input: TEST_TEXT,
    });
  });

  it("given a custom program that fails, when running test --json, then the error code is command-failed, the exit is 1 and nothing of its output or arguments is shown", async () => {
    // Given
    const { run, runner } = await cli({ notify: { command: [PROGRAM, "--token=SECRET-VALUE"] } });
    runner.customFails = true;
    // When
    const result = await run("test", "--json");
    // Then
    expect(JSON.parse(result.out)).toMatchObject({
      sentThrough: null,
      failed: true,
      delivered: false,
      errorCode: "command-failed",
    });
    expect(result.exitCode).toBe(1);
    expect(`${result.out}${result.err}`).not.toContain("SECRET-VALUE");
  });

  it("given a desktop that does not deliver, when running test --json, then it says fallback, not-delivered, keeps stdout as pure JSON and sends the log line to stderr", async () => {
    // Given
    const { run } = await cli({ osFails: true });
    // When
    const result = await run("test", "--json");
    // Then
    expect(JSON.parse(result.out)).toMatchObject({
      wouldUse: "os",
      sentThrough: "fallback",
      delivered: false,
      errorCode: "not-delivered",
    });
    expect(result.err).toContain("Notification (not sent through WhatsApp)");
    expect(result.exitCode).toBe(0);
  });

  it("given an auto.json with only the old command field, when running status --json, then the planned channel is command and the shape is stable", async () => {
    // Given
    const { run } = await cli({ notify: { command: [PROGRAM] } });
    // When
    const result = await run("status", "--json");
    // Then
    const status = JSON.parse(result.out) as Record<string, unknown>;
    expect(Object.keys(status).sort()).toEqual([
      "os",
      "osSkippedBecause",
      "settings",
      "version",
      "whatsapp",
      "wouldUse",
    ]);
    expect(status).toMatchObject({
      version: 1,
      wouldUse: "command",
      settings: { command: [PROGRAM], channel: "auto", dialogTimeoutSeconds: 60 },
    });
  });
});
