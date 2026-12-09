import { describe, expect, it } from "vitest";
import { LauncherError, LaunchUrgency, runInAccount } from "../src/launcher/index.js";
import {
  ACCOUNT_B,
  ACCOUNT_DEFAULT_SLOT,
  choiceOf,
  FAKE_OAUTH_TOKEN,
  FakeChooser,
  FakeRunner,
  MapDirectory,
  USER_HOME,
} from "./launcher-fixtures.js";

const FOLDER = "/fake-work/projeto";

function setup(options: { exitCode?: number; chooser?: FakeChooser } = {}) {
  const runner = new FakeRunner(options.exitCode ?? 0);
  const deps = {
    directory: new MapDirectory([ACCOUNT_B, ACCOUNT_DEFAULT_SLOT]),
    chooser: options.chooser,
    runner,
    baseEnv: { PATH: "/usr/bin", CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN },
    userHome: USER_HOME,
  };
  return { deps, runner };
}

const base = { folder: FOLDER, urgency: LaunchUrgency.Interactive };

describe("runInAccount", () => {
  it("dado conta B, quando roda `env`, então o filho recebe a pasta de B, a pasta do dono como cwd e nenhum token", async () => {
    const { deps, runner } = setup();

    const outcome = await runInAccount(deps, { ...base, accountId: "work-b", command: ["env"] });

    expect(outcome.exitCode).toBe(0);
    expect(runner.requests).toHaveLength(1);
    const [request] = runner.requests;
    expect(request?.command).toBe("env");
    expect(request?.cwd).toBe(FOLDER);
    expect(request?.env.CLAUDE_CONFIG_DIR).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
    expect(JSON.stringify(request?.env)).not.toContain(FAKE_OAUTH_TOKEN);
  });

  it("dado conta de slot padrão, quando roda, então CLAUDE_CONFIG_DIR não é definida", async () => {
    const { deps, runner } = setup();

    await runInAccount(deps, { ...base, accountId: "slot-padrao", command: ["claude", "-p", "oi"] });

    expect("CLAUDE_CONFIG_DIR" in (runner.requests[0]?.env ?? {})).toBe(false);
    expect(runner.requests[0]?.args).toEqual(["-p", "oi"]);
  });

  it("dado comando que sai com 3, quando roda, então o código 3 é propagado", async () => {
    const { deps } = setup({ exitCode: 3 });

    const outcome = await runInAccount(deps, { ...base, accountId: "work-b", command: ["false"] });

    expect(outcome.exitCode).toBe(3);
  });

  it("dado --auto com escolhedor, quando roda, então usa a conta escolhida e repassa pasta e urgência", async () => {
    const chooser = new FakeChooser(choiceOf("work-b"));
    const { deps, runner } = setup({ chooser });

    const outcome = await runInAccount(deps, {
      folder: FOLDER,
      urgency: LaunchUrgency.Background,
      auto: true,
      command: ["claude"],
    });

    expect(chooser.calls).toEqual([{ folder: FOLDER, urgency: "background" }]);
    expect(outcome.via).toBe("auto");
    expect(runner.requests[0]?.env.CLAUDE_CONFIG_DIR).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
  });

  it("dado --auto sem nenhuma conta disponível, quando roda, então falha listando os motivos e não executa nada", async () => {
    const chooser = new FakeChooser(
      choiceOf(null, [{ accountId: "work-b", reason: "limite batido até 18h" }]),
    );
    const { deps, runner } = setup({ chooser });

    await expect(runInAccount(deps, { ...base, auto: true, command: ["claude"] })).rejects.toThrow(
      /limite batido até 18h/,
    );
    expect(runner.requests).toHaveLength(0);
  });

  it("dado --auto sem escolhedor ligado, quando roda, então avisa que ainda não está ligado", async () => {
    const { deps } = setup();

    await expect(runInAccount(deps, { ...base, auto: true, command: ["claude"] })).rejects.toThrow(
      /ainda não está ligada/,
    );
  });

  it("dado conta inexistente, quando roda, então falha sem executar", async () => {
    const { deps, runner } = setup();

    await expect(
      runInAccount(deps, { ...base, accountId: "nao-existe", command: ["env"] }),
    ).rejects.toBeInstanceOf(LauncherError);
    expect(runner.requests).toHaveLength(0);
  });

  it("dado --account e --auto juntos, ou nenhum, ou sem comando, quando roda, então falha com orientação", async () => {
    const { deps } = setup({ chooser: new FakeChooser(choiceOf("work-b")) });

    await expect(
      runInAccount(deps, { ...base, accountId: "work-b", auto: true, command: ["x"] }),
    ).rejects.toThrow(/não os dois/);
    await expect(runInAccount(deps, { ...base, command: ["x"] })).rejects.toThrow(/--account <id> ou --auto/);
    await expect(runInAccount(deps, { ...base, accountId: "work-b", command: [] })).rejects.toThrow(
      /depois de --/,
    );
  });
});
