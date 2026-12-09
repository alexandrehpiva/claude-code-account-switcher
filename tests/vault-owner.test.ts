import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { SLOT_SERVICE, SourceKind, VaultState } from "../src/swap/constants.js";
import { SwapRefusedError } from "../src/swap/errors.js";
import { folderCredentialService } from "../src/swap/identity.js";
import { type LoginProcessRunner, VaultLogin } from "../src/swap/vault-login.js";
import {
  createLab,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
  listFiles,
  snapshotTree,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) {
    throw new Error("conta fictícia inexistente");
  }
  return found;
}

/** "claude auth login" fictício: grava a identidade e a credencial na pasta de CLAUDE_CONFIG_DIR, como o CLI faria. */
class FakeLoginRunner implements LoginProcessRunner {
  readonly requests: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> }[] =
    [];
  constructor(
    private readonly lab: Lab,
    private readonly outcome: { account: FictionalAccount; generation: number } | { exitCode: number },
    private readonly where: "keychain" | "file" = "keychain",
  ) {}
  async run(request: {
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  }): Promise<number> {
    this.requests.push(request);
    if ("exitCode" in this.outcome) {
      return this.outcome.exitCode;
    }
    const folder = request.env.CLAUDE_CONFIG_DIR;
    if (folder === undefined) {
      throw new Error("login sem CLAUDE_CONFIG_DIR");
    }
    const { account: fictional, generation } = this.outcome;
    await writeFile(
      join(folder, ".claude.json"),
      JSON.stringify({ oauthAccount: fictional.oauthAccount, numStartups: 1 }),
    );
    if (this.where === "keychain") {
      await this.lab.keychain.write(
        folderCredentialService(SLOT_SERVICE, folder),
        KEYCHAIN_ACCOUNT,
        fictional.credential(generation),
      );
    } else {
      await writeFile(join(folder, ".credentials.json"), fictional.credential(generation));
    }
    return 0;
  }
}

function loginFor(lab: Lab, runner: LoginProcessRunner, baseEnv: Record<string, string> = {}): VaultLogin {
  const swapper = lab.swapper();
  return new VaultLogin({
    paths: lab.paths,
    keychain: lab.keychain,
    keychainAccount: KEYCHAIN_ACCOUNT,
    vault: swapper.vault,
    runner,
    baseEnv,
  });
}

async function loginFolders(lab: Lab): Promise<string[]> {
  try {
    return (await readdir(lab.paths.home)).filter((name) => name.startsWith("login-"));
  } catch {
    return [];
  }
}

describe("um dono vivo por credencial: importar de pasta", () => {
  it("dado uma pasta do assistente com credencial viva, quando importa sem --allow-shared-owner, então recusa em português e não copia nada", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const before = await snapshotTree(lab.paths.labKeychainDir);
    // When
    const attempt = lab.swapper().vault.import("b", { kind: SourceKind.Folder, path: folder }, null);
    // Then
    await expect(attempt).rejects.toThrow(/dois lugares/);
    await expect(attempt).rejects.toBeInstanceOf(SwapRefusedError);
    expect(await snapshotTree(lab.paths.labKeychainDir)).toEqual(before);
    expect((await lab.swapper().loadState()).accounts.b).toBeUndefined();
  });

  it("dado a recusa, quando a mensagem é lida, então recomenda o vault login", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    // When
    const error = await lab
      .swapper()
      .vault.import("b", { kind: SourceKind.Folder, path: folder }, null)
      .catch((caught: unknown) => caught);
    // Then
    expect((error as Error).message).toContain("cca vault login");
    expect((error as Error).message).toContain("--allow-shared-owner");
  });

  it("dado --allow-shared-owner, quando importa da pasta, então copia e o estado marca a pasta de origem", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    // When
    const result = await lab
      .swapper()
      .vault.import("b", { kind: SourceKind.Folder, path: folder }, null, { allowSharedOwner: true });
    // Then
    expect(result.warnings.join(" ")).toMatch(/um dono vivo por conta/);
    expect((await lab.swapper().loadState()).accounts.b?.sourceFolder).toBe(folder);
  });

  it("dado o slot padrão, quando importa sem a opção, então continua permitido (mesmo dono)", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    // When
    const result = await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    // Then
    expect(result.source).toBe(SourceKind.Slot);
  });

  it("dado a CLI, quando importa de pasta sem a opção, então sai com código 1 e avisa; com a opção, importa e registra no registro", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const out: string[] = [];
    const err: string[] = [];
    let exitCode = 0;
    const run = async (args: string[]): Promise<void> => {
      const program = new Command("cca").exitOverride();
      registerSwapCommands(program, {
        env: {
          CCA_HOME: lab.paths.home,
          CCA_USER_HOME: lab.paths.userHome,
          CCA_KEYCHAIN_BACKEND: "file",
        },
        io: { out: (text) => out.push(text), err: (text) => err.push(text) },
        setExitCode: (code) => {
          exitCode = code;
        },
        keychainAccount: KEYCHAIN_ACCOUNT,
      });
      await program.parseAsync(args, { from: "user" });
    };
    // When
    await run(["vault", "import", "b", "--from", folder]);
    const refusedCode = exitCode;
    const refusedText = err.join("\n");
    await run(["vault", "import", "b", "--from", folder, "--allow-shared-owner"]);
    // Then
    expect(refusedCode).toBe(1);
    expect(refusedText).toContain("cca vault login");
    expect(exitCode).toBe(0);
    expect(err.join("\n")).toContain("dois donos vivos");
    expect(out.join("\n")).toContain("registrada no registro");
  });
});

describe("cca vault login (login independente)", () => {
  it("dado um login que dá certo, quando guarda, então a conta fica parked com origem login, sem pasta de origem, e o runner recebeu auth login com pasta própria", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    // When
    const result = await loginFor(lab, runner, {
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "FICT-TOKEN-DE-PROCESSO",
      CLAUDE_CONFIG_DIR: "/herdada",
    }).login("b", { label: "Conta B", replace: false });
    // Then
    const request = runner.requests[0];
    expect(request?.args).toEqual(["auth", "login"]);
    expect(request?.env.CLAUDE_CONFIG_DIR).toContain(lab.paths.home);
    expect(request?.env.CLAUDE_CONFIG_DIR).not.toBe("/herdada");
    expect(request?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(request?.env.PATH).toBe("/usr/bin");
    expect(result.source).toBe(SourceKind.Login);
    const entry = (await lab.swapper().loadState()).accounts.b;
    expect(entry?.state).toBe(VaultState.Parked);
    expect(entry?.sourceFolder).toBeNull();
    expect(entry?.vaultObsolete).toBe(false);
    expect((await lab.swapper().vault.get("b")).credential).toBe(account(lab, "b").credential(1));
  });

  it("dado login concluído, quando termina, então a pasta temporária e o item de Keychain com o sufixo dela somem", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    const itemsBefore = await listFiles(lab.paths.labKeychainDir);
    // When
    await loginFor(lab, runner).login("b", { label: null, replace: false });
    // Then
    expect(await loginFolders(lab)).toEqual([]);
    const folder = runner.requests[0]?.env.CLAUDE_CONFIG_DIR ?? "";
    expect(await lab.keychain.exists(folderCredentialService(SLOT_SERVICE, folder), KEYCHAIN_ACCOUNT)).toBe(
      false,
    );
    const itemsAfter = await listFiles(lab.paths.labKeychainDir);
    expect(itemsAfter.length).toBe(itemsBefore.length + 1);
  });

  it("dado o CLI gravar a credencial em .credentials.json, quando guarda, então também funciona", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "c"), generation: 2 }, "file");
    // When
    await loginFor(lab, runner).login("c", { label: null, replace: false });
    // Then
    expect((await lab.swapper().vault.get("c")).credential).toBe(account(lab, "c").credential(2));
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("dado login que falha (código 1), quando roda, então nada é guardado e a pasta temporária é apagada", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    // When
    const attempt = loginFor(lab, new FakeLoginRunner(lab, { exitCode: 1 })).login("b", {
      label: null,
      replace: false,
    });
    // Then
    await expect(attempt).rejects.toThrow(/código 1/);
    expect((await lab.swapper().loadState()).accounts.b).toBeUndefined();
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("dado login que termina sem gravar credencial, quando roda, então recusa e limpa", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner: LoginProcessRunner = { run: async () => 0 };
    // When
    const attempt = loginFor(lab, runner).login("b", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/não achei a credencial/);
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("dado id já no cofre, quando faz login sem --replace, então recusa antes de abrir o login", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 3 });
    // When
    const attempt = loginFor(lab, runner).login("a", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/--replace/);
    expect(runner.requests).toHaveLength(0);
  });

  it("dado --replace com a mesma conta real, quando refaz o login de uma conta ativa, então segue ativa e o cofre guarda o login novo como backup", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 9 });
    // When
    await loginFor(lab, runner).login("a", { label: null, replace: true });
    // Then
    const state = await lab.swapper().loadState();
    expect(state.activeAccountId).toBe("a");
    expect(state.accounts.a?.state).toBe(VaultState.Active);
    expect((await lab.swapper().vault.get("a")).credential).toBe(account(lab, "a").credential(9));
  });

  it("dado --replace com outra conta real, quando o login é de outra pessoa, então recusa", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    // When
    const attempt = loginFor(lab, runner).login("a", { label: null, replace: true });
    // Then
    await expect(attempt).rejects.toThrow(/outra conta real/);
    expect((await lab.swapper().vault.get("a")).credential).toBe(account(lab, "a").credential(1));
  });

  it("dado a mesma conta real já no cofre com outro id, quando faz login, então recusa e limpa", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 2 });
    // When
    const attempt = loginFor(lab, runner).login("a-outro", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/já está no cofre como a/);
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("dado login feito, quando varre diário, estado, saída da CLI e pasta de estado, então nenhum segredo fictício aparece", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const out: string[] = [];
    const err: string[] = [];
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    const program = new Command("cca").exitOverride();
    registerSwapCommands(program, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      setExitCode: () => {},
      keychainAccount: KEYCHAIN_ACCOUNT,
      loginRunner: runner,
      baseEnv: { PATH: "/usr/bin" },
    });
    // When
    await program.parseAsync(["vault", "login", "b", "--label", "Conta B"], { from: "user" });
    // Then
    const text = [...out, ...err].join("\n");
    expect(text).toContain("login independente");
    expect(text).toContain("registrada no registro");
    const files = await snapshotTree(lab.paths.home);
    for (const [name, content] of Object.entries(files)) {
      if (name.startsWith("lab-keychain/")) continue;
      for (const secret of account(lab, "b").secrets(1)) {
        expect(content, name).not.toContain(secret);
      }
    }
    for (const secret of account(lab, "b").secrets(1)) {
      expect(text).not.toContain(secret);
    }
    expect((await stat(join(lab.paths.home, "accounts.json"))).mode & 0o777).toBe(0o600);
  });
});
