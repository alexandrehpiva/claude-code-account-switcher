import { describe, expect, it } from "vitest";
import { CommandNotifier } from "../src/notify/command-notifier.js";
import { createNotifier } from "../src/notify/create-notifier.js";
import { FallbackNotifier, stderrTerminalWriter } from "../src/notify/fallback-notifier.js";
import type { NotifyCommandRunner } from "../src/notify/notifier.js";
import {
  WA_NOTIFY_ARGS,
  WA_NOTIFY_HELP_ARGS,
  WA_SOURCE,
  WA_STATUS_ARGS,
  WA_VERSION_ARGS,
  WhatsAppFailure,
  WhatsAppNotifier,
  WhatsAppNotifyError,
} from "../src/notify/whatsapp-notifier.js";

const WA = "/opt/wa/bin/wa";
const HELP = "Usage: wa notify [options]\n  --kind <kind>\n  --source <label>\n  --text <text>\n";
const CONNECTED = '{"state":"connected","account":"x"}';

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

/** Scripted executor: `status` and `notify` answers are set per test; nothing really runs. */
class FakeExecutor implements NotifyCommandRunner {
  readonly calls: Call[] = [];
  version: string | Error = "wa 1.0.0";
  help: string | Error = HELP;
  status: string | Error = CONNECTED;
  notify: string | Error = "";
  custom: string | Error = "";

  private waAnswer(args: readonly string[]): string | Error {
    if (args[0] === "--version") return this.version;
    if (args[0] === "status") return this.status;
    if (args[0] === "notify" && args[1] === "--help") return this.help;
    return this.notify;
  }

  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    const answer = command === WA ? this.waAnswer(args) : this.custom;
    if (answer instanceof Error) throw answer;
    return answer;
  }
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (error: unknown) => error,
  );
}

describe("WhatsAppNotifier", () => {
  it("given wa installed and connected, when it sends, then it checks version, status and help, then sends the text on stdin with the exact argv", async () => {
    // Given
    const executor = new FakeExecutor();
    const notifier = new WhatsAppNotifier(executor, WA);
    // When
    const channel = await notifier.send("Swapped the account.");
    // Then
    expect(channel).toBe("whatsapp");
    expect(executor.calls).toEqual([
      { command: WA, args: ["--version"], input: undefined },
      { command: WA, args: ["status", "--json"], input: undefined },
      { command: WA, args: ["notify", "--help"], input: undefined },
      {
        command: WA,
        args: ["notify", "--kind", "final_report", "--source", "cca", "--text", "-"],
        input: "Swapped the account.",
      },
    ]);
    expect(WA_STATUS_ARGS).toEqual(["status", "--json"]);
    expect(WA_NOTIFY_ARGS).toEqual(["notify", "--kind", "final_report", "--source", "cca", "--text", "-"]);
    expect(WA_VERSION_ARGS).toEqual(["--version"]);
    expect(WA_NOTIFY_HELP_ARGS).toEqual(["notify", "--help"]);
    expect(WA_SOURCE).toBe("cca");
  });

  it("given a message, when it sends, then the text never appears in any argv", async () => {
    // Given
    const executor = new FakeExecutor();
    const text = "left work-a, 91% of the week used";
    // When
    await new WhatsAppNotifier(executor, WA).send(text);
    // Then
    expect(JSON.stringify(executor.calls.map((call) => [call.command, ...call.args]))).not.toContain(
      "work-a",
    );
  });

  it("given wa not installed, when it sends, then it fails as not-installed without running anything", async () => {
    // Given
    const executor = new FakeExecutor();
    // When
    const error = await failureOf(new WhatsAppNotifier(executor, null).send("x"));
    // Then
    expect(error).toBeInstanceOf(WhatsAppNotifyError);
    expect(error).toMatchObject({ reason: WhatsAppFailure.NotInstalled });
    expect(executor.calls).toEqual([]);
  });

  it.each(["stopped", "connecting", "awaiting_login", "", 3])(
    "given the state %j, when it sends, then it fails as not-connected and does not send",
    async (state) => {
      // Given
      const executor = new FakeExecutor();
      executor.status = JSON.stringify({ state });
      // When
      const error = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
      // Then
      expect(error).toMatchObject({ reason: WhatsAppFailure.NotConnected });
      expect(executor.calls).toHaveLength(2);
    },
  );

  it("given a status object without state, when it sends, then it fails as not-connected", async () => {
    // Given
    const executor = new FakeExecutor();
    executor.status = "{}";
    // When
    const error = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
    // Then
    expect(error).toMatchObject({ reason: WhatsAppFailure.NotConnected });
  });

  it.each(["not json", "", "[1]", "null", '"connected"'])(
    "given the status output %j, when it sends, then it fails as status-failed and does not send",
    async (output) => {
      // Given
      const executor = new FakeExecutor();
      executor.status = output;
      // When
      const error = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
      // Then
      expect(error).toMatchObject({ reason: WhatsAppFailure.StatusFailed });
      expect(executor.calls).toHaveLength(2);
    },
  );

  it("given the status command exiting non-zero or timing out, when it sends, then it fails as status-failed", async () => {
    // Given
    const executor = new FakeExecutor();
    executor.status = new Error("the command exited with code 1");
    const timedOut = new FakeExecutor();
    timedOut.status = new Error("the command took too long");
    // When
    const first = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
    const second = await failureOf(new WhatsAppNotifier(timedOut, WA).send("x"));
    // Then
    expect(first).toMatchObject({ reason: WhatsAppFailure.StatusFailed });
    expect(second).toMatchObject({ reason: WhatsAppFailure.StatusFailed });
  });

  it("given the status ok but the notify command failing or timing out, when it sends, then it fails as send-failed with a fixed message", async () => {
    // Given
    const executor = new FakeExecutor();
    executor.notify = new Error("the command exited with code 2: wa notify --text secret-argument");
    const timedOut = new FakeExecutor();
    timedOut.notify = new Error("the command took too long");
    // When
    const first = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
    const second = await failureOf(new WhatsAppNotifier(timedOut, WA).send("x"));
    // Then
    expect(first).toMatchObject({ reason: WhatsAppFailure.SendFailed });
    expect((first as Error).message).toBe("the WhatsApp Agent Assistant did not send the message");
    expect(second).toMatchObject({ reason: WhatsAppFailure.SendFailed });
  });

  it("given wa --version exiting non-zero or timing out, when it sends, then it fails as not-installed and checks nothing else", async () => {
    // Given
    const failing = new FakeExecutor();
    failing.version = new Error("the command exited with code 1");
    const timedOut = new FakeExecutor();
    timedOut.version = new Error("the command took too long");
    // When
    const first = await failureOf(new WhatsAppNotifier(failing, WA).send("x"));
    const second = await failureOf(new WhatsAppNotifier(timedOut, WA).send("x"));
    // Then
    expect(first).toMatchObject({ reason: WhatsAppFailure.NotInstalled });
    expect(second).toMatchObject({ reason: WhatsAppFailure.NotInstalled });
    expect(failing.calls).toHaveLength(1);
  });

  it.each([
    ["without --source", "Usage: wa notify [options]\n  --kind <kind>\n  --text <text>\n"],
    ["empty", ""],
  ])(
    "given the notify help %s, when it sends, then it fails as unsupported and does not send",
    async (_name, help) => {
      // Given
      const executor = new FakeExecutor();
      executor.help = help;
      // When
      const error = await failureOf(new WhatsAppNotifier(executor, WA).send("x"));
      // Then
      expect(error).toMatchObject({ reason: WhatsAppFailure.Unsupported });
      expect(executor.calls.at(-1)?.args).toEqual(["notify", "--help"]);
      expect(executor.calls.some((call) => call.args.includes("final_report"))).toBe(false);
    },
  );

  it("given wa notify --help exiting non-zero or timing out, when it sends, then it fails as unsupported", async () => {
    // Given
    const failing = new FakeExecutor();
    failing.help = new Error("the command exited with code 2");
    const timedOut = new FakeExecutor();
    timedOut.help = new Error("the command took too long");
    // When
    const first = await failureOf(new WhatsAppNotifier(failing, WA).send("x"));
    const second = await failureOf(new WhatsAppNotifier(timedOut, WA).send("x"));
    // Then
    expect(first).toMatchObject({ reason: WhatsAppFailure.Unsupported });
    expect(second).toMatchObject({ reason: WhatsAppFailure.Unsupported });
  });

  it("given the help changing between two sends, when it sends twice, then every send repeats all three checks", async () => {
    // Given
    const executor = new FakeExecutor();
    const notifier = new WhatsAppNotifier(executor, WA);
    // When
    await notifier.send("one");
    executor.help = "Usage: wa notify\n";
    const second = await failureOf(notifier.send("two"));
    // Then
    expect(second).toMatchObject({ reason: WhatsAppFailure.Unsupported });
    expect(executor.calls.filter((call) => call.args[0] === "--version")).toHaveLength(2);
    expect(
      executor.calls.filter((call) => call.args[0] === "notify" && call.args[1] === "--help"),
    ).toHaveLength(2);
  });

  it("given two sends, when the state changes between them, then each send checks the status again", async () => {
    // Given
    const executor = new FakeExecutor();
    const notifier = new WhatsAppNotifier(executor, WA);
    // When
    await notifier.send("one");
    executor.status = '{"state":"stopped"}';
    const second = await failureOf(notifier.send("two"));
    // Then
    expect(second).toMatchObject({ reason: WhatsAppFailure.NotConnected });
    expect(executor.calls.filter((call) => call.args[0] === "status")).toHaveLength(2);
  });
});

describe("FallbackNotifier", () => {
  it("given a terminal and a log, when it sends, then it writes the message to both and reports the fallback channel", async () => {
    // Given
    const terminal: string[] = [];
    const log: string[] = [];
    const notifier = new FallbackNotifier({
      writeTerminal: (text) => terminal.push(text),
      log: (line) => log.push(line),
    });
    // When
    const channel = await notifier.send("Line one.\nLine two.");
    // Then
    expect(channel).toBe("fallback");
    expect(terminal).toEqual(["Line one.\nLine two."]);
    expect(log).toEqual(["Notification (not sent through WhatsApp): Line one. Line two."]);
  });

  it("given no terminal, when it sends, then it only logs", async () => {
    // Given
    const log: string[] = [];
    // When
    const channel = await new FallbackNotifier({ writeTerminal: null, log: (line) => log.push(line) }).send(
      "Hi",
    );
    // Then
    expect(channel).toBe("fallback");
    expect(log).toHaveLength(1);
  });

  it("given a terminal that throws, when it sends, then it still logs and does not throw", async () => {
    // Given
    const log: string[] = [];
    const notifier = new FallbackNotifier({
      writeTerminal: () => {
        throw new Error("closed");
      },
      log: (line) => log.push(line),
    });
    // When
    const channel = await notifier.send("Hi");
    // Then
    expect(channel).toBe("fallback");
    expect(log).toHaveLength(1);
  });

  it("given stderr as a terminal or not, when the writer is built, then it exists only for a TTY and writes to stderr", () => {
    // Given
    const original = process.stderr.isTTY;
    const written: string[] = [];
    const originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    try {
      // When
      process.stderr.isTTY = false;
      const none = stderrTerminalWriter();
      process.stderr.isTTY = true;
      const writer = stderrTerminalWriter();
      writer?.("Hello");
      // Then
      expect(none).toBeNull();
      expect(written.join("")).toContain("Hello");
    } finally {
      process.stderr.write = originalWrite;
      process.stderr.isTTY = original;
    }
  });
});

describe("CommandNotifier", () => {
  it("given an argv, when it sends, then the program runs without a shell with the text on stdin and the channel is command", async () => {
    // Given
    const executor = new FakeExecutor();
    // When
    const channel = await new CommandNotifier(executor, ["my-notifier", "--stdin"]).send("Hello");
    // Then
    expect(channel).toBe("command");
    expect(executor.calls).toEqual([{ command: "my-notifier", args: ["--stdin"], input: "Hello" }]);
  });

  it("given an empty argv, when it sends, then it throws", async () => {
    // Given
    const notifier = new CommandNotifier(new FakeExecutor(), []);
    // When / Then
    await expect(notifier.send("x")).rejects.toThrow("empty notification command");
  });
});

describe("createNotifier", () => {
  function build(options: {
    executor: FakeExecutor;
    wa?: string | null;
    custom?: readonly string[] | null;
    log?: string[];
  }) {
    const log = options.log ?? [];
    return createNotifier({
      runner: options.executor,
      customCommand: options.custom ?? null,
      writeTerminal: null,
      log: (line) => log.push(line),
      resolveExecutable: async (name) =>
        name === "wa" ? (options.wa === undefined ? WA : options.wa) : null,
    });
  }

  it("given a custom command and wa installed, when it sends, then the custom command wins and wa is not touched", async () => {
    // Given
    const executor = new FakeExecutor();
    // When
    const channel = await build({ executor, custom: ["my-notifier"] }).send("Hi");
    // Then
    expect(channel).toBe("command");
    expect(executor.calls.map((call) => call.command)).toEqual(["my-notifier"]);
  });

  it("given a custom command that fails, when it sends, then it throws (no silent fallback)", async () => {
    // Given
    const executor = new FakeExecutor();
    executor.custom = new Error("boom");
    // When / Then
    await expect(build({ executor, custom: ["my-notifier"] }).send("Hi")).rejects.toThrow("boom");
  });

  it("given no custom command and wa connected, when it sends, then it goes through WhatsApp", async () => {
    // Given
    const executor = new FakeExecutor();
    // When
    const channel = await build({ executor }).send("Hi");
    // Then
    expect(channel).toBe("whatsapp");
  });

  it.each([
    ["wa absent", { wa: null }],
    ["wa --version failing", { version: new Error("x") }],
    ["wa without --source", { help: "Usage: wa notify\n" }],
    ["wa not connected", { status: '{"state":"stopped"}' }],
    ["status invalid", { status: "oops" }],
    ["send failing", { notify: new Error("x") }],
  ] as const)(
    "given %s, when it sends, then the fallback handles it and the log has the message",
    async (_name, setup) => {
      // Given
      const executor = new FakeExecutor();
      if ("version" in setup) executor.version = setup.version;
      if ("help" in setup) executor.help = setup.help;
      if ("status" in setup) executor.status = setup.status;
      if ("notify" in setup) executor.notify = setup.notify;
      const log: string[] = [];
      // When
      const channel = await build({ executor, log, ...("wa" in setup ? { wa: setup.wa } : {}) }).send(
        "Hello there",
      );
      // Then
      expect(channel).toBe("fallback");
      expect(log).toEqual(["Notification (not sent through WhatsApp): Hello there"]);
      if ("wa" in setup) expect(executor.calls).toEqual([]);
    },
  );

  it("given wa installed after the first send, when it sends again, then it is found without restarting", async () => {
    // Given
    const executor = new FakeExecutor();
    let installed: string | null = null;
    const notifier = createNotifier({
      runner: executor,
      customCommand: null,
      writeTerminal: null,
      log: () => undefined,
      resolveExecutable: async () => installed,
    });
    // When
    const first = await notifier.send("one");
    installed = WA;
    const second = await notifier.send("two");
    // Then
    expect([first, second]).toEqual(["fallback", "whatsapp"]);
  });

  it("given no executable lookup, when it sends, then wa counts as not installed", async () => {
    // Given
    const executor = new FakeExecutor();
    const notifier = createNotifier({
      runner: executor,
      customCommand: null,
      writeTerminal: null,
      log: () => undefined,
    });
    // When
    const channel = await notifier.send("x");
    // Then
    expect(channel).toBe("fallback");
    expect(executor.calls).toEqual([]);
  });
});
