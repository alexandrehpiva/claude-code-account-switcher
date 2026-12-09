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
    directory: new MapDirectory([ACCOUNT_B, ACCOUNT_DEFAULT_SLOT]),
    chooser: new FakeChooser(choiceOf("work-b")),
    runner: state.runner,
    confirm: async (message) => {
      state.confirmations.push(message);
      return overrides.answer ?? true;
    },
    baseEnv: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN, CLAUDE_CONFIG_DIR: "/herdada" },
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
  it("dado conta B e `-- env`, quando roda, então o filho recebe a pasta de B, a saída é propagada e nada vaza no texto", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--", "env");

    expect(h.runner.requests[0]?.env.CLAUDE_CONFIG_DIR).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
    expect(h.exitCode).toBe(5);
    expect(h.stderr).toContain("Conta work-b (Work B)");
    expect(h.stderr + h.stdout).not.toContain(FAKE_OAUTH_TOKEN);
  });

  it("dado argumentos com hífen depois de `--`, quando roda, então chegam intactos ao comando", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--quiet", "--", "claude", "-p", "oi", "--model", "x");

    expect(h.runner.requests[0]?.args).toEqual(["-p", "oi", "--model", "x"]);
    expect(h.stderr).toBe("");
  });

  it("dado --folder relativo, quando roda, então o cwd do filho é a pasta resolvida", async () => {
    const h = harness();

    await h.run("run", "--account", "work-b", "--folder", "sub", "--quiet", "--", "env");

    expect(h.runner.requests[0]?.cwd).toBe(join(workDir, "sub"));
  });

  it("dado --auto, quando roda, então a conta vem do escolhedor e a urgência padrão é interactive", async () => {
    const chooser = new FakeChooser(choiceOf("work-b"));
    const h = harness({ chooser });

    await h.run("run", "--auto", "--", "claude");
    await h.run("run", "--auto", "--urgency", "background", "--", "claude");

    expect(chooser.calls.map((call) => call.urgency)).toEqual(["interactive", "background"]);
    expect(h.stderr).toContain("escolhida automaticamente");
  });

  it("dado conta inexistente, quando roda, então imprime o erro em português, sai com 1 e não executa", async () => {
    const h = harness();

    await h.run("run", "--account", "fantasma", "--", "env");

    expect(h.stderr).toContain('Conta "fantasma" não está no registro.');
    expect(h.exitCode).toBe(1);
    expect(h.runner.requests).toHaveLength(0);
  });

  it("dado registro em arquivo e processo real, quando roda B, então o filho vê a pasta de B; slot padrão não vê variável e herdada some", async () => {
    const registry = join(workDir, "accounts.json");
    const folderB = join(workDir, "claude-b");
    await mkdir(folderB);
    await writeFile(
      registry,
      JSON.stringify({
        version: 1,
        accounts: [
          makeAccount({ id: "b", configDir: folderB }),
          makeAccount({ id: "padrao", configDir: null }),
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
    await h.run("run", "--account", "padrao", "--quiet", "--", process.execPath, "-e", script(outDefault));

    expect(await readFile(outB, "utf8")).toBe(folderB);
    expect(await readFile(outDefault, "utf8")).toBe("undefined");
    expect(exitB).toBe(4);
    expect(h.exitCode).toBe(4);
  });
});

describe("cca env", () => {
  it("dado conta B, quando roda, então imprime só as linhas de shell", async () => {
    const h = harness();

    await h.run("env", "work-b");

    expect(h.stdout).toContain(`export CLAUDE_CONFIG_DIR='${USER_HOME}/.claude-accounts/claude-work-b'`);
    expect(h.stdout).not.toContain(FAKE_OAUTH_TOKEN);
  });

  it("dado slot padrão, quando roda, então remove a variável em vez de exportar", async () => {
    const h = harness();

    await h.run("env", "slot-padrao");

    expect(h.stdout).toContain("unset CLAUDE_CONFIG_DIR");
    expect(h.stdout).not.toContain("export");
  });
});

describe("cca vscode-setting", () => {
  const settingsFile = () => join(workDir, ".vscode", "settings.json");

  it("dado conta B sem --write, quando roda, então imprime o trecho, avisa da recarga e não grava nada", async () => {
    const h = harness();

    await h.run("vscode-setting", "work-b");

    expect(JSON.parse(h.stdout)).toEqual({
      "claudeCode.environmentVariables": [
        { name: "CLAUDE_CONFIG_DIR", value: `${USER_HOME}/.claude-accounts/claude-work-b` },
      ],
    });
    expect(h.stderr).toContain("recarregar a janela");
    expect(h.stderr).toContain("nada foi gravado");
    expect(h.confirmations).toHaveLength(0);
    await expect(stat(join(workDir, ".vscode"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("dado --via terminal, quando roda, então imprime useTerminal e o ambiente do terminal", async () => {
    const h = harness();

    await h.run("vscode-setting", "work-b", "--via", "terminal");

    expect(JSON.parse(h.stdout)["claudeCode.useTerminal"]).toBe(true);
  });

  it("dado --write e confirmação aceita, quando roda, então grava depois de perguntar com o caminho do arquivo", async () => {
    const h = harness({ answer: true });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.confirmations).toHaveLength(1);
    expect(h.confirmations[0]).toContain(settingsFile());
    const saved = JSON.parse(await readFile(settingsFile(), "utf8"));
    expect(saved["claudeCode.environmentVariables"][0].name).toBe("CLAUDE_CONFIG_DIR");
  });

  it("dado --write e confirmação negada, quando roda, então nada é gravado", async () => {
    const h = harness({ answer: false });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.stderr).toContain("Nada foi gravado.");
    await expect(stat(settingsFile())).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("dado --write sem terminal interativo, quando roda, então recusa sem perguntar nem gravar", async () => {
    const h = harness({ interactive: false });

    await h.run("vscode-setting", "work-b", "--write");

    expect(h.stderr).toContain("Sem terminal interativo");
    expect(h.exitCode).toBe(1);
    expect(h.confirmations).toHaveLength(0);
    await expect(stat(settingsFile())).rejects.toMatchObject({ code: "ENOENT" });
  });
});
