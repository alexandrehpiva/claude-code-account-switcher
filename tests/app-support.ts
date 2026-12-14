import { PassThrough } from "node:stream";
import { Command } from "commander";

export interface CommandResult {
  readonly out: string[];
  readonly err: string[];
  exitCode: number;
}

/** The I/O deps every command module accepts, wired to a capture. */
export interface CaptureDeps {
  readonly io: { out(text: string): void; err(text: string): void };
  readonly setExitCode: (code: number) => void;
}

/** Registers commands on a fresh program, runs one argument list and captures what was printed. */
export async function runCommand(
  register: (program: Command, base: CaptureDeps) => void,
  args: readonly string[],
): Promise<CommandResult> {
  const result: CommandResult = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  register(program, {
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
  });
  await program.parseAsync([...args], { from: "user" });
  return result;
}

/** A line the app received from `cca` in the app mode. */
export interface AppLine {
  event?: string;
  nonce?: string;
  method?: string;
  action?: string;
  summary?: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string; detail?: Record<string, unknown> };
  [key: string]: unknown;
}

export type AppReply = (question: AppLine) => string | null | Promise<string | null>;

/** The line that approves a question, the way the app's window would send it. */
export const approve = (question: AppLine): string =>
  JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "approve" });

/**
 * The app side of the protocol for tests: collects every line `cca` prints and answers each `confirm-required`
 * with what `reply` says (a line to send, or null to stay silent).
 */
export class AppDriver {
  readonly input = new PassThrough();
  readonly printed: string[] = [];
  readonly stderr: string[] = [];
  readonly lines: AppLine[] = [];
  exitCode = 0;

  constructor(
    private readonly reply: AppReply = approve,
    /** Reacts to any other line `cca` prints (for example answers a `code-required`); may write to `input`. */
    private readonly onEvent: (line: AppLine, input: PassThrough) => void = () => undefined,
  ) {}

  readonly io = {
    out: (text: string): void => {
      this.printed.push(text);
      let parsed: AppLine | null = null;
      try {
        parsed = JSON.parse(text) as AppLine;
      } catch {
        parsed = null;
      }
      if (parsed === null) return;
      this.lines.push(parsed);
      this.onEvent(parsed, this.input);
      if (parsed.event === "confirm-required") {
        void Promise.resolve(this.reply(parsed)).then((line) => {
          if (line !== null) this.input.write(`${line}\n`);
        });
      }
    },
    err: (text: string): void => {
      this.stderr.push(text);
    },
  };

  readonly setExitCode = (code: number): void => {
    this.exitCode = code;
  };

  /** What `cca` printed, raw, for scanning for leaks. */
  all(): string {
    return [...this.printed, ...this.stderr].join("\n");
  }

  events(): string[] {
    return this.lines.flatMap((line) => (line.event === undefined ? [] : [line.event]));
  }

  result(): Record<string, unknown> | undefined {
    return this.lines.find((line) => line.event === "result")?.result;
  }

  error(): AppLine["error"] {
    return this.lines.find((line) => line.error !== undefined)?.error;
  }
}
