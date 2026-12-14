import { describe, expect, it } from "vitest";
import {
  AskStatus,
  cleanDisplayText,
  MAX_NOTIFICATION_CHARS,
  OsChannel,
  OsFailure,
  OsNotifyError,
} from "../src/notify/os-channel.js";
import { detectOsPlatform, OsPlatform } from "../src/notify/os-platform.js";
import { encodePowerShell, WINDOWS_DIALOG_SCRIPT, WINDOWS_NOTIFY_SCRIPT } from "../src/notify/os-scripts.js";
import { GUI_ENV, osDeps } from "./notify-os-support.js";

describe("detectOsPlatform", () => {
  it.each([
    ["macOS", { platform: "darwin", env: {}, procVersion: null }, OsPlatform.Macos],
    [
      "WSL by the distro name",
      { platform: "linux", env: { WSL_DISTRO_NAME: "Ubuntu" }, procVersion: "Linux" },
      OsPlatform.Wsl,
    ],
    [
      "WSL by the interop variable",
      { platform: "linux", env: { WSL_INTEROP: "/run/WSL/1_interop" }, procVersion: null },
      OsPlatform.Wsl,
    ],
    [
      "WSL by the kernel string",
      { platform: "linux", env: {}, procVersion: "Linux version 5.15 (microsoft-standard-WSL2)" },
      OsPlatform.Wsl,
    ],
    [
      "a plain Linux",
      { platform: "linux", env: {}, procVersion: "Linux version 6.1 (debian)" },
      OsPlatform.Linux,
    ],
    ["native Windows", { platform: "win32", env: {}, procVersion: null }, OsPlatform.Unsupported],
  ])("given %s, when the platform is detected, then it is classified", (_name, facts, expected) => {
    // Given / When / Then
    expect(detectOsPlatform(facts)).toBe(expected);
  });
});

describe("cleanDisplayText", () => {
  it("given control, invisible and direction characters, when cleaned, then only visible text and line breaks remain", () => {
    // Given
    const dirty = "a\u0007b‮c​d\te\nf\u0000";
    // When / Then
    expect(cleanDisplayText(dirty, 100)).toBe("abcd e\nf");
  });

  it("given a text over the limit, when cleaned, then it is cut with an ellipsis at exactly the limit", () => {
    // Given / When
    const out = cleanDisplayText("x".repeat(900), MAX_NOTIFICATION_CHARS);
    // Then
    expect(Array.from(out)).toHaveLength(MAX_NOTIFICATION_CHARS);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("OsChannel notification", () => {
  it("given macOS with osascript, when notifying, then argv holds a fixed script and the text only as data, with no shell", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    const hostile = 'done" & (do shell script "touch /tmp/x") & "';
    // When
    await new OsChannel(deps).notify(hostile);
    // Then
    const [call] = runner.calls;
    expect(call?.command).toBe("/fake/bin/osascript");
    expect(call?.args).toEqual([
      "-e",
      "on run argv",
      "-e",
      "display notification (item 2 of argv) with title (item 1 of argv)",
      "-e",
      "end run",
      "cca",
      hostile,
    ]);
    expect(call?.args.slice(0, 6).join(" ")).not.toContain("shell script");
  });

  it("given WSL with powershell.exe, when notifying, then the script is fixed and the text travels as base64 JSON on stdin", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Wsl, ["powershell.exe"]);
    // When
    await new OsChannel(deps).notify("swapped work-a -> personal '; Remove-Item *");
    // Then
    const [call] = runner.calls;
    expect(call?.command).toBe("/fake/bin/powershell.exe");
    expect(call?.args).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodePowerShell(WINDOWS_NOTIFY_SCRIPT),
    ]);
    const data = JSON.parse(Buffer.from(call?.input ?? "", "base64").toString("utf8"));
    expect(data).toEqual({ title: "cca", text: "swapped work-a -> personal '; Remove-Item *" });
    expect(Buffer.from(call?.args[5] ?? "", "base64").toString("utf16le")).toBe(WINDOWS_NOTIFY_SCRIPT);
    expect(WINDOWS_NOTIFY_SCRIPT).not.toContain("Remove-Item");
  });

  it("given WSL without powershell.exe on the PATH but at the Windows folder, when notifying, then that file is used", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Wsl, []);
    const known = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    // When
    await new OsChannel({ ...deps, fileExists: async (file) => file === known }).notify("hi");
    // Then
    expect(runner.calls[0]?.command).toBe(known);
  });

  it("given Linux with notify-send, when notifying, then the text follows a double dash so it cannot be read as an option", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Linux, ["notify-send"]);
    // When
    await new OsChannel(deps).notify("--urgency=critical boom");
    // Then
    expect(runner.calls[0]?.args).toEqual(["--app-name", "cca", "--", "cca", "--urgency=critical boom"]);
  });

  it.each([
    ["no program", OsPlatform.Linux, [], {}, OsFailure.NoProgram],
    ["a program that fails", OsPlatform.Linux, ["notify-send"], { exitCode: 1 }, OsFailure.Failed],
    [
      "a program that hangs",
      OsPlatform.Macos,
      ["osascript"],
      { exitCode: null, timedOut: true },
      OsFailure.TimedOut,
    ],
    ["an unsupported platform", OsPlatform.Unsupported, [], {}, OsFailure.Unsupported],
  ])(
    "given %s, when notifying, then it throws a fixed message without the text",
    async (_n, platform, programs, result, reason) => {
      // Given
      const { deps, runner } = osDeps(platform, programs);
      runner.fallback = { stdout: "the secret text", exitCode: 0, timedOut: false, ...result };
      // When
      const error = await new OsChannel(deps).notify("secret-label").then(
        () => null,
        (e: unknown) => e,
      );
      // Then
      expect(error).toBeInstanceOf(OsNotifyError);
      expect((error as OsNotifyError).reason).toBe(reason);
      expect((error as OsNotifyError).message).not.toContain("secret");
    },
  );
});

describe("OsChannel dialog", () => {
  const request = { text: "Swap to personal?", buttons: ["Swap", "Wait"], timeoutSeconds: 30 };

  it("given macOS, when the owner presses a button, then the answer is that button and the process had a hard timeout", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    runner.answer("/fake/bin/osascript", { stdout: "ANSWER Wait\n" });
    // When
    const result = await new OsChannel(deps).ask(request);
    // Then
    expect(result).toEqual({ status: AskStatus.Answered, answer: "Wait", index: 1, detail: null });
    const call = runner.calls[0];
    expect(call?.args.slice(-5)).toEqual(["cca", "Swap to personal?", "30", "Swap", "Wait"]);
    expect(call?.timeoutMs).toBe(40_000);
  });

  it("given macOS, when the dialog gives up by itself, then the status is timeout", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    runner.answer("/fake/bin/osascript", { stdout: "TIMEOUT\n" });
    // When / Then
    expect((await new OsChannel(deps).ask(request)).status).toBe(AskStatus.Timeout);
  });

  it("given macOS, when the owner cancels (exit 1), then it is dismissed and nothing is answered", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    runner.answer("/fake/bin/osascript", { exitCode: 1 });
    // When
    const result = await new OsChannel(deps).ask(request);
    // Then
    expect(result).toMatchObject({ status: AskStatus.Dismissed, answer: null });
  });

  it("given a process that hangs and is killed, when asking, then the result is a timeout, never a wait", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    runner.answer("/fake/bin/osascript", { exitCode: null, timedOut: true });
    // When / Then
    expect((await new OsChannel(deps).ask(request)).status).toBe(AskStatus.Timeout);
  });

  it("given WSL, when the form answers with an index, then the label of that button is returned and the script is the fixed form", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Wsl, ["powershell.exe"]);
    runner.answer("/fake/bin/powershell.exe", { stdout: "ANSWER 0\r\n" });
    // When
    const result = await new OsChannel(deps).ask(request);
    // Then
    expect(result).toMatchObject({ status: AskStatus.Answered, answer: "Swap", index: 0 });
    const call = runner.calls[0];
    expect(Buffer.from(call?.args[5] ?? "", "base64").toString("utf16le")).toBe(WINDOWS_DIALOG_SCRIPT);
    expect(JSON.parse(Buffer.from(call?.input ?? "", "base64").toString("utf8"))).toEqual({
      title: "cca",
      text: "Swap to personal?",
      buttons: ["Swap", "Wait"],
      timeoutSeconds: 30,
    });
  });

  it("given WSL, when the form closes without a choice, then it is dismissed", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Wsl, ["powershell.exe"]);
    runner.answer("/fake/bin/powershell.exe", { stdout: "DISMISSED\n" });
    // When / Then
    expect((await new OsChannel(deps).ask(request)).status).toBe(AskStatus.Dismissed);
  });

  it("given Linux with zenity and a display, when the owner picks a row, then the label is returned; exit 5 is a timeout", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Linux, ["zenity"], GUI_ENV);
    runner.answer("/fake/bin/zenity", { stdout: "Wait\n" });
    const channel = new OsChannel(deps);
    // When
    const answered = await channel.ask(request);
    runner.answer("/fake/bin/zenity", { exitCode: 5 });
    const timedOut = await channel.ask(request);
    // Then
    expect(answered).toMatchObject({ status: AskStatus.Answered, answer: "Wait" });
    expect(timedOut.status).toBe(AskStatus.Timeout);
    expect(runner.calls[0]?.args).toEqual([
      "--list",
      "--title=cca",
      "--text=Swap to personal?",
      "--column=Option",
      "--hide-header",
      "--timeout=30",
      "--",
      "Swap",
      "Wait",
    ]);
  });

  it("given Linux with only kdialog, when the owner picks an item, then the tag maps back to the label", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Linux, ["kdialog"], GUI_ENV);
    runner.answer("/fake/bin/kdialog", { stdout: "1\n" });
    // When
    const result = await new OsChannel(deps).ask(request);
    // Then
    expect(result).toMatchObject({ status: AskStatus.Answered, answer: "Wait", index: 1 });
    expect(runner.calls[0]?.args).toEqual([
      "--title",
      "cca",
      "--menu",
      "Swap to personal?",
      "0",
      "Swap",
      "1",
      "Wait",
    ]);
  });

  it("given Linux without a graphical session, when asking, then nothing is started and the result is unavailable", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Linux, ["zenity"], {});
    // When
    const result = await new OsChannel(deps).ask(request);
    // Then
    expect(result.status).toBe(AskStatus.Unavailable);
    expect(runner.calls).toHaveLength(0);
  });

  it.each([
    ["no buttons", { ...request, buttons: [] }],
    ["four buttons", { ...request, buttons: ["a", "b", "c", "d"] }],
    ["repeated labels", { ...request, buttons: ["a", "a"] }],
    ["an empty question", { ...request, text: "  " }],
  ])("given %s, when asking, then it is refused before any program runs", async (_name, bad) => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    // When
    const result = await new OsChannel(deps).ask(bad);
    // Then
    expect(result.status).toBe(AskStatus.Unavailable);
    expect(runner.calls).toHaveLength(0);
  });

  it("given a label that starts with dashes, when asking on Linux, then the dashes are dropped so it cannot be an option", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Linux, ["zenity"], GUI_ENV);
    runner.answer("/fake/bin/zenity", { stdout: "rm\n" });
    // When
    await new OsChannel(deps).ask({ ...request, buttons: ["--rm", "No"] });
    // Then
    expect(runner.calls[0]?.args.slice(-3)).toEqual(["--", "rm", "No"]);
  });
});

describe("OsChannel probe", () => {
  it("given Linux without notify-send and without a display, when probed, then both tools say what is missing", async () => {
    // Given
    const { deps } = osDeps(OsPlatform.Linux, []);
    // When
    const probe = await new OsChannel(deps).probe();
    // Then
    expect(probe.notification).toMatchObject({ available: false, program: null });
    expect(probe.dialog.available).toBe(false);
    expect(probe.dialog.detail).toContain("no graphical session");
  });

  it("given macOS with osascript, when probed, then both are available and nothing was run", async () => {
    // Given
    const { deps, runner } = osDeps(OsPlatform.Macos, ["osascript"]);
    // When
    const probe = await new OsChannel(deps).probe();
    // Then
    expect(probe.notification.available && probe.dialog.available).toBe(true);
    expect(runner.calls).toHaveLength(0);
  });
});
