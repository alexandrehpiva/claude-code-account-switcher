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

const FOLDER = "/fake-work/project";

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
  it("given account B, when it runs `env`, then the child gets B's folder, the requested folder as cwd and no token", async () => {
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

  it("given a default-slot account, when it runs, then CLAUDE_CONFIG_DIR is not set", async () => {
    const { deps, runner } = setup();

    await runInAccount(deps, { ...base, accountId: "default-slot", command: ["claude", "-p", "hi"] });

    expect("CLAUDE_CONFIG_DIR" in (runner.requests[0]?.env ?? {})).toBe(false);
    expect(runner.requests[0]?.args).toEqual(["-p", "hi"]);
  });

  it("given a command that exits with 3, when it runs, then code 3 is propagated", async () => {
    const { deps } = setup({ exitCode: 3 });

    const outcome = await runInAccount(deps, { ...base, accountId: "work-b", command: ["false"] });

    expect(outcome.exitCode).toBe(3);
  });

  it("given --auto with a chooser, when it runs, then it uses the chosen account and passes the folder and urgency", async () => {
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

  it("given --auto with no account available, when it runs, then it fails listing the reasons and executes nothing", async () => {
    const chooser = new FakeChooser(
      choiceOf(null, [{ accountId: "work-b", reason: "limit reached until 6 PM" }]),
    );
    const { deps, runner } = setup({ chooser });

    await expect(runInAccount(deps, { ...base, auto: true, command: ["claude"] })).rejects.toThrow(
      /limit reached until 6 PM/,
    );
    expect(runner.requests).toHaveLength(0);
  });

  it("given --auto without a chooser wired, when it runs, then it says it is not available yet", async () => {
    const { deps } = setup();

    await expect(runInAccount(deps, { ...base, auto: true, command: ["claude"] })).rejects.toThrow(
      /not available yet/,
    );
  });

  it("given an unknown account, when it runs, then it fails without executing", async () => {
    const { deps, runner } = setup();

    await expect(
      runInAccount(deps, { ...base, accountId: "does-not-exist", command: ["env"] }),
    ).rejects.toBeInstanceOf(LauncherError);
    expect(runner.requests).toHaveLength(0);
  });

  it("given --account and --auto together, or neither, or no command, when it runs, then it fails with guidance", async () => {
    const { deps } = setup({ chooser: new FakeChooser(choiceOf("work-b")) });

    await expect(
      runInAccount(deps, { ...base, accountId: "work-b", auto: true, command: ["x"] }),
    ).rejects.toThrow(/not both/);
    await expect(runInAccount(deps, { ...base, command: ["x"] })).rejects.toThrow(/--account <id> or --auto/);
    await expect(runInAccount(deps, { ...base, accountId: "work-b", command: [] })).rejects.toThrow(
      /after --/,
    );
  });
});
