import type { ExecutableResolver } from "./notifier.js";
import type { OsCommandRunner } from "./os-command.js";
import { OsPlatform } from "./os-platform.js";
import {
  MACOS_DIALOG_SCRIPT,
  MACOS_NOTIFY_SCRIPT,
  powerShellArgs,
  WINDOWS_DIALOG_SCRIPT,
  WINDOWS_NOTIFY_SCRIPT,
} from "./os-scripts.js";

export const OS_TITLE = "cca";
export const MAX_NOTIFICATION_CHARS = 500;
export const MAX_DIALOG_CHARS = 800;
export const MAX_BUTTON_CHARS = 30;
export const MAX_BUTTONS = 3;
/** A notification program that has not returned in this long (ms) is killed. */
const NOTIFY_TIMEOUT_MS = 15_000;
/** Extra time (ms) beyond the dialog's own timeout before the process is killed (start-up of the program). */
const DIALOG_GRACE_MS = 10_000;
const MS_PER_SECOND = 1000;

const MACOS_PROGRAM = "osascript";
const WSL_PROGRAM = "powershell.exe";
/** Where Windows keeps it; used when WSL interop did not put the Windows folders on the PATH (a systemd job). */
const WSL_PROGRAM_FALLBACKS: readonly string[] = [
  "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
];
const LINUX_NOTIFY_PROGRAM = "notify-send";
const LINUX_DIALOG_PROGRAMS: readonly string[] = ["zenity", "kdialog"];

export interface OsChannelDeps {
  readonly platform: OsPlatform;
  readonly runner: OsCommandRunner;
  /** Finds a program on the PATH (the same lookup used for `claude` and `wa`). */
  readonly resolveExecutable: ExecutableResolver;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Whether a file exists; absent = the fixed WSL locations are not tried. */
  readonly fileExists?: (file: string) => Promise<boolean>;
}

export const OsFailure = {
  Unsupported: "unsupported",
  NoProgram: "no-program",
  Failed: "failed",
  TimedOut: "timed-out",
} as const;
export type OsFailure = (typeof OsFailure)[keyof typeof OsFailure];

const FAILURE_MESSAGES: Readonly<Record<OsFailure, string>> = {
  [OsFailure.Unsupported]: "desktop notifications are only supported on macOS and Linux (including WSL)",
  [OsFailure.NoProgram]: "no desktop notification program was found",
  [OsFailure.Failed]: "the desktop notification program did not show the message",
  [OsFailure.TimedOut]: "the desktop notification program did not answer in time and was stopped",
};

/** Fixed, safe message per failure: the output of the program is discarded because it may carry the text. */
export class OsNotifyError extends Error {
  constructor(readonly reason: OsFailure) {
    super(FAILURE_MESSAGES[reason]);
    this.name = "OsNotifyError";
  }
}

export const AskStatus = {
  Answered: "answered",
  /** Nobody answered in time; the dialog was closed. */
  Timeout: "timeout",
  /** The window was closed or cancelled without choosing. */
  Dismissed: "dismissed",
  /** There is nothing to show a dialog with (no program, no graphical session, invalid request). */
  Unavailable: "unavailable",
  /** The program ran and failed. */
  Failed: "failed",
} as const;
export type AskStatus = (typeof AskStatus)[keyof typeof AskStatus];

export interface AskRequest {
  readonly text: string;
  /** One to three labels; the answer is one of them. */
  readonly buttons: readonly string[];
  readonly timeoutSeconds: number;
}

export interface AskResult {
  readonly status: AskStatus;
  /** The chosen label (status `answered`). */
  readonly answer: string | null;
  readonly index: number | null;
  /** A fixed sentence that says why there was no answer; null when answered. */
  readonly detail: string | null;
}

/** One tool of the channel (notification or dialog) as the status shows it. */
export interface ToolProbe {
  readonly available: boolean;
  /** Program that would run; null when none. */
  readonly program: string | null;
  /** Fixed sentence: what works or what is missing. */
  readonly detail: string;
}

export interface OsProbe {
  readonly platform: OsPlatform;
  readonly notification: ToolProbe;
  readonly dialog: ToolProbe;
}

/**
 * Cleans text that becomes part of a desktop message: control characters (except the line break) and invisible or
 * direction-changing characters are dropped, tabs become spaces, and the length is capped. The text is only ever
 * passed as data, so this is hygiene for the display, not protection against code.
 */
export function cleanDisplayText(text: string, maxChars: number): string {
  const kept: string[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\n") kept.push(char);
    else if (char === "\t") kept.push(" ");
    else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    else if (code >= 0x200b && code <= 0x200f) continue;
    else if (code >= 0x202a && code <= 0x202e) continue;
    else if (code >= 0x2066 && code <= 0x2069) continue;
    else if (code === 0xfeff) continue;
    else kept.push(char);
  }
  const chars = kept.join("").trim();
  const all = Array.from(chars);
  return all.length <= maxChars
    ? chars
    : `${all
        .slice(0, maxChars - 1)
        .join("")
        .trimEnd()}…`;
}

/** A button label: one line, no leading dash (a program could read it as an option), short. */
function cleanButton(label: string): string {
  const oneLine = cleanDisplayText(label, MAX_BUTTON_CHARS).replaceAll("\n", " ").trim();
  return oneLine.replace(/^-+/u, "").trim();
}

function unavailable(detail: string): AskResult {
  return { status: AskStatus.Unavailable, answer: null, index: null, detail };
}

function noAnswer(status: AskStatus, detail: string): AskResult {
  return { status, answer: null, index: null, detail };
}

/**
 * The desktop channel: a notification (fire and forget) and a dialog with buttons, through the programs each system
 * already has. Programs are found by looking for them, never by guessing from the system name. Every run goes by
 * argv with no shell and a hard timeout, so nothing here can block a swap.
 */
export class OsChannel {
  constructor(private readonly deps: OsChannelDeps) {}

  get platform(): OsPlatform {
    return this.deps.platform;
  }

  /** What would run on this machine, without showing anything. */
  async probe(): Promise<OsProbe> {
    const platform = this.deps.platform;
    if (platform === OsPlatform.Unsupported) {
      const none: ToolProbe = {
        available: false,
        program: null,
        detail: FAILURE_MESSAGES[OsFailure.Unsupported],
      };
      return { platform, notification: none, dialog: none };
    }
    if (platform === OsPlatform.Macos) {
      const program = await this.deps.resolveExecutable(MACOS_PROGRAM);
      const tool = this.toolProbe(program, `${MACOS_PROGRAM} not found`);
      return { platform, notification: tool, dialog: tool };
    }
    if (platform === OsPlatform.Wsl) {
      const program = await this.windowsPowerShell();
      const tool = this.toolProbe(
        program,
        `${WSL_PROGRAM} not found (WSL interop is off or the Windows folders are not on the PATH)`,
      );
      return { platform, notification: tool, dialog: tool };
    }
    const notify = await this.deps.resolveExecutable(LINUX_NOTIFY_PROGRAM);
    const dialog = await this.linuxDialogProgram();
    return {
      platform,
      notification: this.toolProbe(notify, `${LINUX_NOTIFY_PROGRAM} not found (install libnotify)`),
      dialog: this.hasDisplay()
        ? this.toolProbe(dialog, "zenity or kdialog not found")
        : {
            available: false,
            program: dialog,
            detail: "no graphical session (DISPLAY and WAYLAND_DISPLAY are empty)",
          },
    };
  }

  /** Shows the message; throws `OsNotifyError` (fixed text) when it could not. */
  async notify(text: string): Promise<void> {
    const body = cleanDisplayText(text, MAX_NOTIFICATION_CHARS);
    const platform = this.deps.platform;
    if (platform === OsPlatform.Unsupported) throw new OsNotifyError(OsFailure.Unsupported);
    if (platform === OsPlatform.Macos) {
      const program = await this.deps.resolveExecutable(MACOS_PROGRAM);
      if (program === null) throw new OsNotifyError(OsFailure.NoProgram);
      await this.runNotification(program, macosArgs(MACOS_NOTIFY_SCRIPT, [OS_TITLE, body]));
      return;
    }
    if (platform === OsPlatform.Wsl) {
      const program = await this.windowsPowerShell();
      if (program === null) throw new OsNotifyError(OsFailure.NoProgram);
      await this.runNotification(
        program,
        powerShellArgs(WINDOWS_NOTIFY_SCRIPT),
        jsonBase64({ title: OS_TITLE, text: body }),
      );
      return;
    }
    const program = await this.deps.resolveExecutable(LINUX_NOTIFY_PROGRAM);
    if (program === null) throw new OsNotifyError(OsFailure.NoProgram);
    await this.runNotification(program, ["--app-name", OS_TITLE, "--", OS_TITLE, body]);
  }

  /** Shows a dialog and waits for a button; never throws and never waits past the timeout. */
  async ask(request: AskRequest): Promise<AskResult> {
    const buttons = request.buttons.map(cleanButton);
    if (buttons.length < 1 || buttons.length > MAX_BUTTONS || buttons.some((button) => button === "")) {
      return unavailable(`a dialog needs one to ${MAX_BUTTONS} non-empty button labels`);
    }
    if (new Set(buttons).size !== buttons.length) return unavailable("the button labels must be different");
    const text = cleanDisplayText(request.text, MAX_DIALOG_CHARS);
    if (text === "") return unavailable("the question is empty");
    const seconds = Math.max(1, Math.floor(request.timeoutSeconds));
    const timeoutMs = seconds * MS_PER_SECOND + DIALOG_GRACE_MS;
    const platform = this.deps.platform;
    if (platform === OsPlatform.Unsupported) return unavailable(FAILURE_MESSAGES[OsFailure.Unsupported]);
    if (platform === OsPlatform.Macos) {
      const program = await this.deps.resolveExecutable(MACOS_PROGRAM);
      if (program === null) return unavailable(`${MACOS_PROGRAM} not found`);
      const args = macosArgs(MACOS_DIALOG_SCRIPT, [OS_TITLE, text, String(seconds), ...buttons]);
      return this.runDialog(program, args, undefined, timeoutMs, buttons, parseAnswerLabel);
    }
    if (platform === OsPlatform.Wsl) {
      const program = await this.windowsPowerShell();
      if (program === null) return unavailable(`${WSL_PROGRAM} not found`);
      const input = jsonBase64({ title: OS_TITLE, text, buttons, timeoutSeconds: seconds });
      return this.runDialog(
        program,
        powerShellArgs(WINDOWS_DIALOG_SCRIPT),
        input,
        timeoutMs,
        buttons,
        parseAnswerIndex,
      );
    }
    if (!this.hasDisplay())
      return unavailable("no graphical session (DISPLAY and WAYLAND_DISPLAY are empty)");
    const zenity = await this.deps.resolveExecutable("zenity");
    if (zenity !== null) {
      const args = [
        "--list",
        `--title=${OS_TITLE}`,
        `--text=${text}`,
        "--column=Option",
        "--hide-header",
        `--timeout=${seconds}`,
        "--",
        ...buttons,
      ];
      return this.runDialog(
        zenity,
        args,
        undefined,
        timeoutMs,
        buttons,
        parseAnswerLabelOnly,
        ZENITY_TIMEOUT_EXIT,
      );
    }
    const kdialog = await this.deps.resolveExecutable("kdialog");
    if (kdialog !== null) {
      const menu = buttons.flatMap((label, index) => [String(index), label]);
      const args = ["--title", OS_TITLE, "--menu", text, ...menu];
      return this.runDialog(kdialog, args, undefined, timeoutMs, buttons, parseAnswerTag);
    }
    return unavailable("zenity or kdialog not found");
  }

  private hasDisplay(): boolean {
    return (this.deps.env.DISPLAY ?? "") !== "" || (this.deps.env.WAYLAND_DISPLAY ?? "") !== "";
  }

  private toolProbe(program: string | null, missing: string): ToolProbe {
    return program === null
      ? { available: false, program: null, detail: missing }
      : { available: true, program, detail: "found" };
  }

  private async linuxDialogProgram(): Promise<string | null> {
    for (const name of LINUX_DIALOG_PROGRAMS) {
      const found = await this.deps.resolveExecutable(name);
      if (found !== null) return found;
    }
    return null;
  }

  private async windowsPowerShell(): Promise<string | null> {
    const onPath = await this.deps.resolveExecutable(WSL_PROGRAM);
    if (onPath !== null) return onPath;
    for (const file of WSL_PROGRAM_FALLBACKS) {
      if ((await this.deps.fileExists?.(file)) === true) return file;
    }
    return null;
  }

  private async runNotification(program: string, args: readonly string[], input?: string): Promise<void> {
    const result = await this.deps.runner.run(program, args, {
      timeoutMs: NOTIFY_TIMEOUT_MS,
      ...(input === undefined ? {} : { input }),
    });
    if (result.timedOut) throw new OsNotifyError(OsFailure.TimedOut);
    if (result.exitCode !== 0) throw new OsNotifyError(OsFailure.Failed);
  }

  private async runDialog(
    program: string,
    args: readonly string[],
    input: string | undefined,
    timeoutMs: number,
    buttons: readonly string[],
    parse: AnswerParser,
    timeoutExitCode: number | null = null,
  ): Promise<AskResult> {
    const result = await this.deps.runner.run(program, args, {
      timeoutMs,
      ...(input === undefined ? {} : { input }),
    });
    if (result.timedOut || (timeoutExitCode !== null && result.exitCode === timeoutExitCode)) {
      return noAnswer(AskStatus.Timeout, "nobody answered in time; the dialog was closed");
    }
    const parsed = parse(result.stdout, buttons);
    if (parsed === "timeout")
      return noAnswer(AskStatus.Timeout, "nobody answered in time; the dialog was closed");
    if (typeof parsed === "number") {
      if (result.exitCode !== 0) return noAnswer(AskStatus.Failed, "the dialog program failed");
      return { status: AskStatus.Answered, answer: buttons[parsed] ?? null, index: parsed, detail: null };
    }
    if (result.exitCode === 0 || result.exitCode === 1) {
      return noAnswer(AskStatus.Dismissed, "the dialog was closed without an answer");
    }
    return noAnswer(AskStatus.Failed, "the dialog program failed");
  }
}

/** zenity exits with 5 when `--timeout` closes the dialog. */
const ZENITY_TIMEOUT_EXIT = 5;

/** An index into the buttons, "timeout", or null = no recognisable answer. */
type AnswerParser = (stdout: string, buttons: readonly string[]) => number | "timeout" | null;

const ANSWER_PREFIX = "ANSWER ";
const TIMEOUT_WORD = "TIMEOUT";

function firstLine(stdout: string): string {
  return (stdout.split("\n")[0] ?? "").replace(/\r$/u, "");
}

/** macOS: `ANSWER <label>` or `TIMEOUT`. */
const parseAnswerLabel: AnswerParser = (stdout, buttons) => {
  const line = firstLine(stdout);
  if (line === TIMEOUT_WORD) return "timeout";
  if (!line.startsWith(ANSWER_PREFIX)) return null;
  const index = buttons.indexOf(line.slice(ANSWER_PREFIX.length));
  return index === -1 ? null : index;
};

/** Windows: `ANSWER <index>`, `TIMEOUT` or `DISMISSED`. */
const parseAnswerIndex: AnswerParser = (stdout, buttons) => {
  const line = firstLine(stdout);
  if (line === TIMEOUT_WORD) return "timeout";
  if (!line.startsWith(ANSWER_PREFIX)) return null;
  const index = Number(line.slice(ANSWER_PREFIX.length));
  return Number.isInteger(index) && index >= 0 && index < buttons.length ? index : null;
};

/** zenity `--list`: prints the chosen label. */
const parseAnswerLabelOnly: AnswerParser = (stdout, buttons) => {
  const index = buttons.indexOf(firstLine(stdout));
  return index === -1 ? null : index;
};

/** kdialog `--menu`: prints the chosen tag, which is the index. */
const parseAnswerTag: AnswerParser = (stdout, buttons) => {
  const line = firstLine(stdout);
  const index = Number(line);
  return line !== "" && Number.isInteger(index) && index >= 0 && index < buttons.length ? index : null;
};

/** `osascript -e <line> ... <argument>...`: every script line is its own `-e`; the data follows as `argv`. */
function macosArgs(script: readonly string[], data: readonly string[]): readonly string[] {
  return [...script.flatMap((line) => ["-e", line]), ...data];
}

/** The data of a PowerShell script: JSON, as base64 of UTF-8, so no console code page can alter it. */
function jsonBase64(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}
