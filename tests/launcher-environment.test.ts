import { describe, expect, it } from "vitest";
import {
  buildAccountEnvironment,
  renderShellEnv,
  resolveConfigDir,
  shellQuote,
} from "../src/launcher/index.js";
import {
  ACCOUNT_B,
  ACCOUNT_DEFAULT_SLOT,
  FAKE_OAUTH_TOKEN,
  makeAccount,
  USER_HOME,
} from "./launcher-fixtures.js";

describe("account environment", () => {
  it("given account B with its own folder, when it builds the environment, then CLAUDE_CONFIG_DIR points to B's folder and the rest is preserved", () => {
    const { env, configDir } = buildAccountEnvironment(
      ACCOUNT_B,
      { PATH: "/usr/bin", HOME: USER_HOME },
      USER_HOME,
    );

    expect(configDir).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
    expect(env.CLAUDE_CONFIG_DIR).toBe(configDir);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("given a default-slot account and an inherited CLAUDE_CONFIG_DIR, when it builds the environment, then the variable does not exist in the child", () => {
    const { env, configDir } = buildAccountEnvironment(
      ACCOUNT_DEFAULT_SLOT,
      { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/other/folder" },
      USER_HOME,
    );

    expect(configDir).toBeNull();
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("given an environment with an inherited per-process token and credential folder, when it builds, then they are removed from the child", () => {
    const { env } = buildAccountEnvironment(
      ACCOUNT_B,
      {
        CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: FAKE_OAUTH_TOKEN,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/x",
        CLAUDE_CONFIG_DIR: "/inherited",
      },
      USER_HOME,
    );

    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CONFIG_DIR"]);
    expect(env.CLAUDE_CONFIG_DIR).not.toBe("/inherited");
  });

  it("given a base environment, when it builds, then the base object is not modified", () => {
    const base = { CLAUDE_CONFIG_DIR: "/inherited", PATH: "/bin" };

    buildAccountEnvironment(ACCOUNT_DEFAULT_SLOT, base, USER_HOME);

    expect(base).toEqual({ CLAUDE_CONFIG_DIR: "/inherited", PATH: "/bin" });
  });

  it("given a folder with a tilde, when it resolves, then it expands to the user home", () => {
    const account = makeAccount({ id: "t", configDir: "~/.claude-accounts/claude-t" });

    expect(resolveConfigDir(account, USER_HOME)).toBe(`${USER_HOME}/.claude-accounts/claude-t`);
  });

  it("given a relative folder, when it resolves, then it refuses with an English message", () => {
    const account = makeAccount({ id: "r", configDir: "relative/folder" });

    expect(() => resolveConfigDir(account, USER_HOME)).toThrow(/not an absolute path/);
  });

  it("given an account with an explicit ~/.claude, when it builds, then it warns that it is a different Keychain item", () => {
    const account = makeAccount({ id: "e", configDir: `${USER_HOME}/.claude` });

    const { warnings } = buildAccountEnvironment(account, {}, USER_HOME);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/different Keychain item/);
  });
});

describe("account environment on Linux", () => {
  it("given an account with an explicit ~/.claude on Linux, when it builds, then the warning is about the identity file, not the Keychain", () => {
    const account = makeAccount({ id: "e", configDir: `${USER_HOME}/.claude` });

    const { warnings } = buildAccountEnvironment(account, {}, USER_HOME, "linux");

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/\.claude\/\.claude\.json/);
    expect(warnings[0]).not.toMatch(/Keychain/);
  });

  it("given account B on Linux, when it builds, then the environment is the same as on macOS", () => {
    const linux = buildAccountEnvironment(ACCOUNT_B, { PATH: "/usr/bin" }, USER_HOME, "linux");
    const macos = buildAccountEnvironment(ACCOUNT_B, { PATH: "/usr/bin" }, USER_HOME);

    expect(linux).toEqual(macos);
  });
});

describe("shell lines", () => {
  it("given account B, when it renders, then it exports the quoted folder and unsets the other account variables", () => {
    const text = renderShellEnv(`${USER_HOME}/folder with space`);

    expect(text).toContain(`export CLAUDE_CONFIG_DIR='${USER_HOME}/folder with space'`);
    expect(text).toContain("unset CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).not.toContain("unset CLAUDE_CONFIG_DIR");
  });

  it("given the default slot, when it renders, then it unsets CLAUDE_CONFIG_DIR instead of exporting", () => {
    const text = renderShellEnv(null);

    expect(text).toContain("unset CLAUDE_CONFIG_DIR");
    expect(text).not.toContain("export");
  });

  it("given a value with a single quote, when it escapes, then the shell receives the literal value", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});
