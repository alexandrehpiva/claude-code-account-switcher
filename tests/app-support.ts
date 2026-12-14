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
