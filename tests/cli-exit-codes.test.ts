import { afterEach, describe, expect, it, vi } from "vitest";
import { buildProgram, runCli } from "../src/cli/program.js";

class Sink {
  readonly out: string[] = [];
  exitCode = 0;
  readonly io = { out: (text: string) => this.out.push(text) };
  setExitCode = (code: number): void => {
    this.exitCode = code;
  };
}

afterEach(() => vi.restoreAllMocks());

describe("exit code of help", () => {
  it.each([
    ["no arguments", [], 1],
    ["a group without a subcommand (account)", ["account"], 1],
    ["a group without a subcommand (settings)", ["settings"], 1],
    ["a group without a subcommand (policy)", ["policy"], 1],
    ["--help", ["--help"], 0],
    ["a command's --help", ["swap", "--help"], 0],
    ["--version", ["--version"], 0],
  ])(
    "given %s, when run, then the exit code is %i as it was before the app protocol",
    async (_name, args, expected) => {
      // Given
      const sink = new Sink();
      vi.spyOn(process.stderr, "write").mockReturnValue(true);
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const program = buildProgram().version("0.0.0");
      // When
      await runCli(program, ["node", "cca", ...args], sink);
      // Then
      expect(sink.exitCode).toBe(expected);
      expect(sink.out).toEqual([]);
    },
  );
});
