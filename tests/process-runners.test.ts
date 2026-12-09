import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandError, realCommandRunner } from "../src/auto/command-runner.js";
import {
  createNodeProcessRunner,
  nodeProcessRunner,
  ProcessTimeoutError,
} from "../src/keychain/process-runner.js";
import { LauncherError } from "../src/launcher/errors.js";
import { NodeProcessRunner } from "../src/launcher/node-process-runner.js";
import { realProcessRunner } from "../src/meter/process-runner.js";
import { UsageSourceError } from "../src/meter/usage-source.js";

/** These runners are the real process boundary; they are exercised with harmless `node` one-liners. */
describe("process runners (real child processes, harmless commands)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cca-proc-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe("keychain nodeProcessRunner", () => {
    it("given stdin input, when running a process that echoes it, then stdout carries the input and exit code is 0", async () => {
      // When
      const result = await nodeProcessRunner.run(
        process.execPath,
        ["-e", "process.stdin.pipe(process.stdout)"],
        { input: "secret-through-stdin" },
      );

      // Then
      expect(result).toEqual({ exitCode: 0, stdout: "secret-through-stdin", stderr: "" });
    });

    it("given a failing process, when running, then it reports the exit code and stderr", async () => {
      // When
      const result = await nodeProcessRunner.run(process.execPath, [
        "-e",
        "console.error('bad'); process.exit(3)",
      ]);

      // Then
      expect(result.exitCode).toBe(3);
      expect(result.stderr).toContain("bad");
    });

    it("given a missing executable, when running, then the spawn error rejects", async () => {
      await expect(nodeProcessRunner.run(join(dir, "does-not-exist"), [])).rejects.toBeDefined();
    });

    it("given a child that hangs, when the timeout passes, then it is killed and the step fails with a clear error", async () => {
      // Given a child that prints its pid and never exits on its own
      const runner = createNodeProcessRunner(150);
      const started = Date.now();
      // When
      const failure = runner.run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        input: "secret-on-stdin",
      });
      // Then
      await expect(failure).rejects.toBeInstanceOf(ProcessTimeoutError);
      await expect(failure).rejects.toThrow(/node did not finish within 0.15 s and was killed/);
      await expect(failure).rejects.not.toThrow(/secret-on-stdin/);
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it("given a hung child and a per-call timeout, when it expires, then the child process is really gone", async () => {
      // Given a child that records its pid and hangs
      const pidFile = join(dir, "child.pid");
      const runner = createNodeProcessRunner(60_000);
      const script = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)`;
      // When
      await expect(runner.run(process.execPath, ["-e", script], { timeoutMs: 500 })).rejects.toBeInstanceOf(
        ProcessTimeoutError,
      );
      // Then
      const pid = Number(await readFile(pidFile, "utf8"));
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
    });

    it("given a child that finishes in time, when a timeout is set, then the result is returned normally", async () => {
      const result = await createNodeProcessRunner(10_000).run(process.execPath, ["-e", "console.log('ok')"]);
      expect(result).toMatchObject({ exitCode: 0, stdout: "ok\n" });
    });

    it("given a process that ignores stdin and exits early, when input is large, then it still resolves", async () => {
      // When
      const result = await nodeProcessRunner.run(process.execPath, ["-e", "process.exit(0)"], {
        input: "x".repeat(2_000_000),
      });

      // Then
      expect(result.exitCode).toBe(0);
    });
  });

  describe("meter realProcessRunner", () => {
    it("given a request, when running, then it creates the private working folder and returns stdout", async () => {
      // Given
      const cwd = join(dir, "work", "folder");

      // When
      const output = await realProcessRunner.run({
        command: process.execPath,
        args: ["-e", "console.log(process.cwd().length > 0 ? 'hello' : '')"],
        cwd,
        timeoutMs: 10_000,
      });

      // Then
      expect(output.trim()).toBe("hello");
      expect((await stat(cwd)).mode & 0o777).toBe(0o700);
    });

    it("given a failing process, when running, then it throws a safe error without the process output", async () => {
      // When
      const result = realProcessRunner.run({
        command: process.execPath,
        args: ["-e", "console.error('LEAKY-DETAIL'); process.exit(2)"],
        cwd: dir,
        timeoutMs: 10_000,
      });

      // Then
      await expect(result).rejects.toBeInstanceOf(UsageSourceError);
      await expect(result).rejects.toThrow("the claude process failed or took too long");
      await expect(result).rejects.not.toThrow(/LEAKY/);
    });

    it("given a process slower than the timeout, when running, then it is killed and fails", async () => {
      await expect(
        realProcessRunner.run({
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 30000)"],
          cwd: dir,
          timeoutMs: 200,
        }),
      ).rejects.toBeInstanceOf(UsageSourceError);
    });
  });

  describe("launcher NodeProcessRunner", () => {
    it("given a command, when running, then it returns the child's exit code and uses the given cwd and env", async () => {
      // When
      const code = await new NodeProcessRunner().run({
        command: process.execPath,
        args: [
          "-e",
          `process.exit(process.cwd() === require('fs').realpathSync(${JSON.stringify(dir)}) && process.env.CCA_PROBE === 'yes' ? 7 : 1)`,
        ],
        env: { CCA_PROBE: "yes", PATH: process.env.PATH ?? "" },
        cwd: dir,
      });

      // Then
      expect(code).toBe(7);
    });

    it("given a missing command, when running, then it rejects with exit code 127", async () => {
      // When
      const result = new NodeProcessRunner().run({
        command: join(dir, "no-such-binary"),
        args: [],
        env: {},
        cwd: dir,
      });

      // Then
      await expect(result).rejects.toBeInstanceOf(LauncherError);
      await expect(result).rejects.toMatchObject({ exitCode: 127 });
    });

    it("given a child killed by a signal, when it closes, then the code is 128 plus the signal number", async () => {
      // When
      const code = await new NodeProcessRunner().run({
        command: process.execPath,
        args: ["-e", "process.kill(process.pid, 'SIGKILL')"],
        env: { PATH: process.env.PATH ?? "" },
        cwd: dir,
      });

      // Then
      expect(code).toBe(128 + 9);
    });

    it("given a non-ENOENT spawn error, when running, then the original error propagates", async () => {
      // Given: cwd that does not exist makes spawn fail with ENOENT too, so use a non-executable file for EACCES.
      const result = new NodeProcessRunner().run({
        command: dir,
        args: [],
        env: {},
        cwd: tmpdir(),
      });

      // When / Then
      await expect(result).rejects.toBeDefined();
    });
  });

  describe("auto realCommandRunner", () => {
    it("given input, when running a process that echoes it, then it resolves with stdout", async () => {
      // When
      const output = await realCommandRunner.run(
        process.execPath,
        ["-e", "process.stdin.pipe(process.stdout)"],
        "payload",
      );

      // Then
      expect(output).toBe("payload");
    });

    it("given a non-zero exit, when running, then it rejects with a safe CommandError that keeps stdout", async () => {
      // When
      const result = realCommandRunner.run(process.execPath, [
        "-e",
        "process.stdout.write('partial'); process.exit(1)",
      ]);

      // Then
      await expect(result).rejects.toBeInstanceOf(CommandError);
      await expect(result).rejects.toMatchObject({
        message: "the command exited with code 1",
        stdout: "partial",
      });
    });

    it("given a missing executable, when running, then it rejects with 'could not be run'", async () => {
      await expect(realCommandRunner.run(join(dir, "missing"), [])).rejects.toThrow(
        "the command could not be run",
      );
    });
  });
});
