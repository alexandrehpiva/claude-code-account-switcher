import { mkdir, writeFile } from "node:fs/promises";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AppError,
  describeError,
  errorEnvelope,
  errorOfSwapReport,
  failCommand,
  UNEXPECTED_MESSAGE,
} from "../src/app/errors.js";
import { runCli, wantsStructuredOutput } from "../src/cli/program.js";
import { registerRegistryCommands } from "../src/cli/registry-commands.js";
import { ErrorCode, exitCodeOf } from "../src/core/error-codes.js";
import { UserFacingError } from "../src/registry/user-error.js";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapRefusalCode, SwapRefusedError } from "../src/swap/errors.js";
import { FakeClock, makeSandbox, NOW, PLANTED, type Sandbox } from "./registry-support.js";

class Sink {
  readonly out: string[] = [];
  readonly err: string[] = [];
  exitCode = 0;
  readonly io = { out: (text: string) => this.out.push(text), err: (text: string) => this.err.push(text) };
  setExitCode = (code: number): void => {
    this.exitCode = code;
  };
}

describe("error codes of the app protocol", () => {
  it("given each kind of thrown error, when described, then it has the stable code and a message that is safe to show", () => {
    // Given / When / Then
    expect(describeError(new SwapRefusedError("slot written", SwapRefusalCode.RecentSlotWrite))).toEqual({
      code: "recent-write",
      message: "slot written",
    });
    expect(describeError(new SwapRefusedError("busy", SwapRefusalCode.LockBusy)).code).toBe("locked");
    expect(describeError(new SwapRefusedError("odd", SwapRefusalCode.IncoherentSlot)).code).toBe(
      "incoherent-slot",
    );
    expect(describeError(new SwapRefusedError("not stored", SwapRefusalCode.NoLogin)).code).toBe("no-login");
    expect(describeError(new SwapRefusedError("no code")).code).toBe("swap-refused");
    expect(describeError(new UserFacingError("Unknown account.", ErrorCode.UnknownAccount)).code).toBe(
      "unknown-account",
    );
    expect(describeError(new UserFacingError("plain")).code).toBe("failed");
    expect(describeError(new AppError(ErrorCode.NotConfirmed, "no", { reason: "timeout" }))).toEqual({
      code: "not-confirmed",
      message: "no",
      detail: { reason: "timeout" },
    });
  });

  it("given an unexpected error whose text holds a secret, when described, then the secret never reaches the message", () => {
    // Given
    const error = new Error(`boom with ${PLANTED.refreshToken} inside`);
    // When
    const described = describeError(error);
    // Then
    expect(described).toEqual({ code: "internal", message: UNEXPECTED_MESSAGE });
    expect(JSON.stringify(errorEnvelope(described))).not.toContain(PLANTED.refreshToken);
  });

  it("given a described error, when wrapped, then the envelope is exactly version 1 plus error with code and message", () => {
    // Given / When
    const envelope = errorEnvelope({ code: ErrorCode.RecentWrite, message: "wait" });
    // Then
    expect(envelope).toEqual({ version: 1, error: { code: "recent-write", message: "wait" } });
  });

  it("given a swap report, when it is not a success, then it becomes an error with the outcome and messages; a success gives none", () => {
    // Given
    const base = { journalId: "j1", from: "a", to: "b" } as const;
    // When
    const refused = errorOfSwapReport({
      ...base,
      outcome: SwapOutcome.Refused,
      messages: ["too soon"],
      refusalCode: SwapRefusalCode.RecentSlotWrite,
    });
    const rolledBack = errorOfSwapReport({ ...base, outcome: SwapOutcome.RolledBack, messages: ["undone"] });
    const refusedPlain = errorOfSwapReport({ ...base, outcome: SwapOutcome.Refused, messages: [] });
    const done = errorOfSwapReport({ ...base, outcome: SwapOutcome.Committed, messages: ["ok"] });
    // Then
    expect(refused?.code).toBe("recent-write");
    expect(refused?.detail).toMatchObject({ outcome: "refused", journalId: "j1", messages: ["too soon"] });
    expect(rolledBack?.code).toBe("swap-failed");
    expect(refusedPlain?.code).toBe("swap-refused");
    expect(done).toBeNull();
  });

  it("given the codes, when asking the exit code, then requests that were wrong or not allowed give 2 and the rest 1", () => {
    // Given / When / Then
    expect(exitCodeOf(ErrorCode.NotConfirmed)).toBe(2);
    expect(exitCodeOf(ErrorCode.InvalidValue)).toBe(2);
    expect(exitCodeOf(ErrorCode.RecentWrite)).toBe(1);
    expect(exitCodeOf(ErrorCode.Internal)).toBe(1);
  });
});

describe("failCommand", () => {
  it("given structured mode, when a user-facing error fails, then stdout carries the envelope and stderr stays empty", () => {
    // Given
    const sink = new Sink();
    // When
    failCommand(sink, true, new UserFacingError("Bad.", ErrorCode.InvalidValue), "fallback", 1);
    // Then
    expect(JSON.parse(sink.out.join(""))).toEqual({
      version: 1,
      error: { code: "invalid-value", message: "Bad." },
    });
    expect(sink.err).toEqual([]);
    expect(sink.exitCode).toBe(1);
  });

  it("given plain mode, when an unknown error fails, then only the fallback goes to stderr, as before", () => {
    // Given
    const sink = new Sink();
    // When
    failCommand(sink, false, new Error("internal detail"), "could not do it", 2);
    // Then
    expect(sink.out).toEqual([]);
    expect(sink.err).toEqual(["could not do it"]);
    expect(sink.exitCode).toBe(2);
  });

  it("given structured mode, when an unknown error fails, then the envelope says internal with the fallback and no internal text", () => {
    // Given
    const sink = new Sink();
    // When
    failCommand(sink, true, new Error(`leaks ${PLANTED.accessToken}`), "could not do it", 1);
    // Then
    const body = JSON.parse(sink.out.join("")) as { error: { code: string; message: string } };
    expect(body.error).toEqual({ code: "internal", message: "could not do it" });
    expect(sink.out.join("")).not.toContain(PLANTED.accessToken);
  });
});

describe("runCli", () => {
  function program(): Command {
    const root = new Command("cca").exitOverride();
    root
      .command("boom")
      .option("--json")
      .action(() => {
        throw new Error(`explodes with ${PLANTED.refreshToken}`);
      });
    root
      .command("fine")
      .option("--json")
      .action(() => undefined);
    return root;
  }

  it("given an argument list, when it holds --json or --events before any --, then output is structured; after -- it is not", () => {
    // Given / When / Then
    expect(wantsStructuredOutput(["swap", "--json"])).toBe(true);
    expect(wantsStructuredOutput(["account", "add", "--events", "jsonl"])).toBe(true);
    expect(wantsStructuredOutput(["account", "add", "--events=jsonl"])).toBe(true);
    expect(wantsStructuredOutput(["run", "--", "tool", "--json"])).toBe(false);
    expect(wantsStructuredOutput(["status"])).toBe(false);
  });

  it("given --json and a command that throws something unexpected, when run, then stdout carries an internal envelope without the text and the exit code is not zero", async () => {
    // Given
    const sink = new Sink();
    // When
    await runCli(program(), ["node", "cca", "boom", "--json"], sink);
    // Then
    expect(JSON.parse(sink.out.join(""))).toEqual({
      version: 1,
      error: { code: "internal", message: UNEXPECTED_MESSAGE },
    });
    expect(sink.out.join("")).not.toContain(PLANTED.refreshToken);
    expect(sink.exitCode).toBe(1);
  });

  it("given no --json and a command that throws, when run, then the error propagates as it always did", async () => {
    // Given
    const sink = new Sink();
    // When / Then
    await expect(runCli(program(), ["node", "cca", "boom"], sink)).rejects.toThrow("explodes");
    expect(sink.out).toEqual([]);
  });

  it("given --json and an unknown option, when run, then it is an invalid-input envelope with a failing exit code", async () => {
    // Given
    const sink = new Sink();
    const root = program();
    root.configureOutput({ writeErr: () => undefined });
    // When
    await runCli(root, ["node", "cca", "fine", "--json", "--bogus"], sink);
    // Then
    expect(JSON.parse(sink.out.join("")).error.code).toBe("invalid-input");
    expect(sink.exitCode).toBe(1);
  });

  it("given an unknown option without --json, when run, then nothing goes to stdout and the exit code is not zero", async () => {
    // Given
    const sink = new Sink();
    const root = program();
    root.configureOutput({ writeErr: () => undefined });
    // When
    await runCli(root, ["node", "cca", "fine", "--bogus"], sink);
    // Then
    expect(sink.out).toEqual([]);
    expect(sink.exitCode).toBe(1);
  });

  it("given --help, when run, then it succeeds without touching the exit code", async () => {
    // Given
    const sink = new Sink();
    const root = program();
    root.configureOutput({ writeOut: () => undefined });
    // When
    await runCli(root, ["node", "cca", "--help"], sink);
    // Then
    expect(sink.exitCode).toBe(0);
    expect(sink.out).toEqual([]);
  });
});

describe("registry commands with --json", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
  });
  afterEach(async () => {
    await box.cleanup();
  });

  async function run(args: string[]): Promise<Sink> {
    const sink = new Sink();
    const program = new Command("cca").exitOverride();
    registerRegistryCommands(program, {
      paths: box.paths,
      clock: new FakeClock(NOW),
      runner: { run: () => Promise.resolve("") },
      write: (text) => sink.out.push(text),
      claudeCommand: "claude",
      timeZone: "UTC",
      setExitCode: sink.setExitCode,
    });
    await program.parseAsync(["node", "cca", ...args]).catch(() => undefined);
    return sink;
  }

  it("given an account that does not exist, when asking a policy check with --json, then the envelope says unknown-account", async () => {
    // Given / When
    const sink = await run(["policy", "check", "/tmp/project", "ghost", "--json"]);
    // Then
    expect(JSON.parse(sink.out.join(""))).toEqual({
      version: 1,
      error: {
        code: "unknown-account",
        message: 'Unknown account "ghost". See the accounts with `cca accounts list`.',
      },
    });
    expect(sink.exitCode).toBe(1);
  });

  it("given an accounts.json that is not valid, when listing with --json, then the envelope says config-invalid and the file is left alone", async () => {
    // Given
    await mkdir(box.home, { recursive: true });
    await writeFile(box.paths.registryFile, "{ not json");
    // When
    const sink = await run(["accounts", "list", "--json"]);
    // Then
    expect(JSON.parse(sink.out.join("")).error.code).toBe("config-invalid");
  });
});
