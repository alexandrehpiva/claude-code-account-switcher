import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LauncherCliDeps, registerLauncherCommands } from "../src/cli/launcher-commands.js";
import { FileAccountDirectory, NodeProcessRunner } from "../src/launcher/index.js";
import {
  ACCOUNT_B,
  ACCOUNT_DEFAULT_SLOT,
  choiceOf,
  FAKE_OAUTH_TOKEN,
  FakeChooser,
  FakeRunner,
  MapDirectory,
  makeAccount,
  USER_HOME,
} from "./launcher-fixtures.js";

interface Harness {
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
  confirmations: string[];
  runner: FakeRunner;
  cwd: string;
  run(...args: string[]): Promise<void>;
}

let workDir: string;
beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "cca-cli-"));
});
afterEach(async () => {
  await rm(workDir, { recursive: true, force: true });
});

function harness(overrides: Partial<LauncherCliDeps> & { answer?: boolean } = {}): Harness {
  const state: Harness = {
    stdout: "",
    stderr: "",
    exitCode: undefined,
    confirmations: [],
    runner: new FakeRunner(5),
    cwd: workDir,
    run: async () => {},
  };
  const deps: LauncherCliDeps = {
    platform: "macos",
    directory: new MapDirectory([ACCOUNT_B, ACCOUNT_DEFAULT_SLOT]),
    chooser: new FakeChooser(choiceOf("work-b")),
    runner: state.runner,
    confirm: async (message) => {
      state.confirmations.push(message);
      return overrides.answer ?? true;
    },
    baseEnv: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR: "/inherited" },
    userHome: USER_HOME,
    cwd: workDir,
    interactive: true,
    stdout: (text) => {
      state.stdout += text;
    },
    stderr: (text) => {
      state.stderr += text;
    },
    setExitCode: (code) => {
      state.exitCode = code;
    },
    ...overrides,
  };
  state.run = async (...args) => {
    const program = new Command().exitOverride();
    registerLauncherCommands(program, deps);
    await program.parseAsync(["node", "cca", ...args]);
  };
  return state;
}

describe("cca run", () => {
  it("given account B and `-- env`, when it runs, then the child gets B's folder, the exit code is propagated and nothing leaks into the text", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--", "env");

    expect(h.runner.requests[0]?.env.CLAUDE_CONFIG_DIR).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
    expect(h.exitCode).toBe(5);
    expect(h.stderr).toContain("Account work-b (Work B)");
    expect(h.stderr + h.stdout).not.toContain(FAKE_OAUTH_TOKEN);
  });

  it("given arguments with hyphens after `--`, when it runs, then they reach the command intact", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--quiet", "--", "claude", "-p", "hi", "--model", "x");

    expect(h.runner.requests[0]?.args).toEqual(["-p", "hi", "--model", "x"]);
    expect(h.stderr).toBe("");
  });

  it("given a relative --folder, when it runs, then the child cwd is the resolved folder", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--folder", "sub", "--quiet", "--", "env");

    expect(h.runner.requests[0]?.cwd).toBe(join(workDir, "sub"));
  });

  it("given --auto, when it runs, then the account comes from the chooser and the default urgency is interactive", async () => {
    const chooser = new FakeChooser(choiceOf("work-b"));
    const h = harness({ chooser });

    await h.run("run", "--auto", "--", "claude");
    await h.run("run", "--auto", "--urgency", "background", "--", "claude");

    expect(chooser.calls.map((call) => call.urgency)).toEqual(["interactive", "background"]);
    expect(h.stderr).toContain("chosen automatically");
  });

  it("given an unknown account, when it runs, then it prints the error, exits with 1 and does not execute", async () => {
    const h = harness();

    await h.run("run", "--account", "ghost", "--", "env");

    expect(h.stderr).toContain('Account "ghost" is not in the registry.');
    expect(h.exitCode).toBe(1);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("given a file registry and a real process, when B runs, then the child sees B's folder; the default slot sees no variable and the inherited one is gone", async () => {
    const registry = join(workDir, "accounts.json");
    const folderB = join(workDir, "claude-b");
    await mkdir(folderB);
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        accounts: [
          makeAccount({ id: "b", configDir: folderB }),
          makeAccount({ id: "default", configDir: null }),
        ],
      }),
    );
    const outB = join(workDir, "out-b.txt");
    const outDefault = join(workDir, "out-default.txt");
    const script = (out: string) =>
      `require("node:fs").writeFileSync(${JSON.stringify(out)}, String(process.env.CLAUDE_CONFIG_DIR)); process.exit(4)`;
    const h = harness({
      directory: new FileAccountDirectory(registry),
      runner: new NodeProcessRunner(),
    });

    await h.run("run", "--account", "b", "--quiet", "--", process.execPath, "-e", script(outB));
    const exitB = h.exitCode;
    await h.run("run", "--account", "default", "--quiet", "--", process.execPath, "-e", script(outDefault));

    expect(await readFile(outB, "utf8")).toBe(folderB);
    expect(await readFile(outDefault, "utf8")).toBe("undefined");
    expect(exitB).toBe(4);
    expect(h.exitCode).toBe(4);
  });
});

describe("cca env", () => {
  it("given account B, when it runs, then it prints only the shell lines", async () => {
    const h = harness();

    await h.run("env", "work-b");

    expect(h.stdout).toContain(`export CLAUDE_CONFIG_DIR='${USER_HOME}/.claude-accounts/claude-work-b'`);
    expect(h.stdout).not.toContain(FAKE_OAUTH_TOKEN);
  });

  it("given the default slot, when it runs, then it unsets the variable instead of exporting", async () => {
    const h = harness();

    await h.run("env", "default-slot");

    expect(h.stdout).toContain("unset CLAUDE_CONFIG_DIR");
    expect(h.stdout).not.toContain("export");
  });
});

describe("cca vscode-setting", () => {
  const settingsFile = () => join(workDir, ".vscode", "settings.json");

  it("given account B without --write, when it runs, then it prints the snippet, warns about the reload and writes nothing", async () => {
    const h = harness();

    await h.run("vscode-setting", "work-b");

    expect(JSON.parse(h.stdout)).toEqual({
      "claudeCode.environmentVariables": [
        { name: "CLAUDE_CONFIG_DIR", value: `${USER_HOME}/.claude-accounts/claude-work-b` },
      ],
    });
    expect(h.stderr).toContain("window is reloaded");
    expect(h.stderr).toContain("nothing was written");
    expect(h.confirmations).toHaveLength(0);
    await expect(stat(join(workDir, ".vscode"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given --via terminal, when it runs, then it prints useTerminal and the terminal environment", async () => {
    const h = harness();

    await h.run("vscode-setting", "work-b", "--via", "terminal");

    expect(JSON.parse(h.stdout)["claudeCode.useTerminal"]).toBe(true);
  });

  it("given --write and an accepted confirmation, when it runs, then it writes after asking with the file path", async () => {
    const h = harness({ answer: true });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.confirmations).toHaveLength(1);
    expect(h.confirmations[0]).toContain(settingsFile());
    const saved = JSON.parse(await readFile(settingsFile(), "utf8"));
    expect(saved["claudeCode.environmentVariables"][0].name).toBe("CLAUDE_CONFIG_DIR");
  });

  it("given --write and a declined confirmation, when it runs, then nothing is written", async () => {
    const h = harness({ answer: false });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.stderr).toContain("Nothing was written.");
    await expect(stat(settingsFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given --write without an interactive terminal, when it runs, then it refuses without asking or writing", async () => {
    const h = harness({ interactive: false });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.stderr).toContain("No interactive terminal");
    expect(h.exitCode).toBe(1);
    expect(h.confirmations).toHaveLength(0);
    await expect(stat(settingsFile())).rejects.toMatchObject({ code: "ENOENT" });
  });
});
