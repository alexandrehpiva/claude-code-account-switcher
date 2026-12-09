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

describe("ambiente da conta", () => {
  it("dado conta B com pasta própria, quando monta o ambiente, então CLAUDE_CONFIG_DIR aponta para a pasta de B e o resto é preservado", () => {
    const { env, configDir } = buildAccountEnvironment(
      ACCOUNT_B,
      { PATH: "/usr/bin", HOME: USER_HOME },
      USER_HOME,
    );

    expect(configDir).toBe(`${USER_HOME}/.claude-accounts/claude-work-b`);
    expect(env.CLAUDE_CONFIG_DIR).toBe(configDir);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("dado conta de slot padrão e CLAUDE_CONFIG_DIR herdado, quando monta o ambiente, então a variável não existe no filho", () => {
    const { env, configDir } = buildAccountEnvironment(
      ACCOUNT_DEFAULT_SLOT,
      { PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/outra/pasta" },
      USER_HOME,
    );

    expect(configDir).toBeNull();
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
    expect(env.PATH).toBe("/usr/bin");
  });

  it("dado ambiente com token por processo e pasta de credencial herdados, quando monta, então são removidos do filho", () => {
    const { env } = buildAccountEnvironment(
      ACCOUNT_B,
      {
        CLAUDE_CODE_OAUTH_TOKEN: FAKE_OAUTH_TOKEN,
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: FAKE_OAUTH_TOKEN,
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/x",
        CLAUDE_CONFIG_DIR: "/herdada",
      },
      USER_HOME,
    );

    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CONFIG_DIR"]);
    expect(env.CLAUDE_CONFIG_DIR).not.toBe("/herdada");
  });

  it("dado ambiente base, quando monta, então o objeto base não é alterado", () => {
    const base = { CLAUDE_CONFIG_DIR: "/herdada", PATH: "/bin" };

    buildAccountEnvironment(ACCOUNT_DEFAULT_SLOT, base, USER_HOME);

    expect(base).toEqual({ CLAUDE_CONFIG_DIR: "/herdada", PATH: "/bin" });
  });

  it("dado pasta com til, quando resolve, então expande para a home do usuário", () => {
    const account = makeAccount({ id: "t", configDir: "~/.claude-accounts/claude-t" });

    expect(resolveConfigDir(account, USER_HOME)).toBe(`${USER_HOME}/.claude-accounts/claude-t`);
  });

  it("dado pasta relativa, quando resolve, então recusa com texto em português", () => {
    const account = makeAccount({ id: "r", configDir: "relativa/pasta" });

    expect(() => resolveConfigDir(account, USER_HOME)).toThrow(/caminho absoluto/);
  });

  it("dado conta com ~/.claude explícito, quando monta, então avisa que é outro item do Keychain", () => {
    const account = makeAccount({ id: "e", configDir: `${USER_HOME}/.claude` });

    const { warnings } = buildAccountEnvironment(account, {}, USER_HOME);

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/outro item do Keychain/);
  });
});

describe("linhas de shell", () => {
  it("dado conta B, quando renderiza, então exporta a pasta entre aspas e remove as demais variáveis de conta", () => {
    const text = renderShellEnv(`${USER_HOME}/pasta com espaço`);

    expect(text).toContain(`export CLAUDE_CONFIG_DIR='${USER_HOME}/pasta com espaço'`);
    expect(text).toContain("unset CLAUDE_CODE_OAUTH_TOKEN");
    expect(text).not.toContain("unset CLAUDE_CONFIG_DIR");
  });

  it("dado slot padrão, quando renderiza, então remove CLAUDE_CONFIG_DIR em vez de exportar", () => {
    const text = renderShellEnv(null);

    expect(text).toContain("unset CLAUDE_CONFIG_DIR");
    expect(text).not.toContain("export");
  });

  it("dado valor com aspa simples, quando escapa, então o shell recebe o valor literal", () => {
    expect(shellQuote("a'b")).toBe(`'a'\\''b'`);
  });
});
