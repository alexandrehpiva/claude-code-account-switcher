import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, KeychainPort } from "../core/types.js";
import { ACCOUNT_SCOPED_ENV_VARS, CONFIG_DIR_ENV } from "../launcher/constants.js";
import { readOauthAccount } from "./claude-json.js";
import { SLOT_SERVICE } from "./constants.js";
import { SwapRefusedError } from "./errors.js";
import { folderCredentialService } from "./identity.js";
import { collectSecrets, Redactor } from "./redaction.js";
import { CREDENTIALS_FILE_NAME, type ImportResult, readCredentialsFile, type Vault } from "./vault.js";

/** Subcomando de login do `claude` 2.1.332 (`claude auth login --help`). */
export const LOGIN_ARGS = ["auth", "login"] as const;
export const LOGIN_FOLDER_PREFIX = "login-";

/** Executa o login com stdio herdado (o dono usa o navegador). Compatível com o `ProcessRunner` do launcher. */
export interface LoginProcessRunner {
  run(request: {
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
    cwd: string;
  }): Promise<number>;
}

export interface VaultLoginDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly vault: Vault;
  readonly runner: LoginProcessRunner;
  /** Ambiente do dono; as variáveis de conta são removidas do filho. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand?: string;
  readonly slotService?: string;
}

export interface LoginOptions {
  readonly label: string | null;
  readonly replace: boolean;
  readonly email?: string;
  readonly sso?: boolean;
}

/**
 * Login independente para o cofre: roda `claude auth login` numa pasta de configuração dedicada e temporária do cca
 * (CLAUDE_CONFIG_DIR próprio), lê a credencial e o `oauthAccount` dessa pasta, guarda no cofre e apaga a pasta e o
 * item de Keychain com o sufixo dela. O login é novo, então a conta ganha token de renovação próprio e nenhum outro
 * lugar o compartilha (um dono vivo por credencial).
 */
export class VaultLogin {
  constructor(private readonly deps: VaultLoginDeps) {}

  async login(id: AccountId, options: LoginOptions): Promise<ImportResult> {
    const { paths, vault } = this.deps;
    await this.assertCanLogin(id, options.replace);
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(paths.home, LOGIN_FOLDER_PREFIX));
    const redactor = new Redactor();
    try {
      const exitCode = await this.deps.runner.run({
        command: this.deps.claudeCommand ?? "claude",
        args: [
          ...LOGIN_ARGS,
          ...(options.email === undefined ? [] : ["--email", options.email]),
          ...(options.sso === true ? ["--sso"] : []),
        ],
        env: this.childEnv(folder),
        cwd: folder,
      });
      if (exitCode !== 0) {
        throw new SwapRefusedError(`o login do claude terminou com código ${exitCode}; nada foi guardado`);
      }
      const credential = await this.readCredential(folder);
      const identity = (await readOauthAccount(join(folder, ".claude.json"))).oauthAccount;
      if (credential === undefined || identity === undefined) {
        throw new SwapRefusedError(
          "o login terminou, mas não achei a credencial e a identidade na pasta temporária; nada foi guardado",
        );
      }
      redactor.add(collectSecrets(credential, identity));
      return await vault.recordLogin(id, credential, identity, options.label, options.replace);
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        throw new SwapRefusedError(redactor.apply(error.message));
      }
      throw error;
    } finally {
      await this.cleanup(folder);
    }
  }

  private async assertCanLogin(id: AccountId, replace: boolean): Promise<void> {
    const state = await this.deps.vault.loadState();
    if (state.accounts[id] !== undefined && !replace) {
      throw new SwapRefusedError(
        `a conta ${id} já está no cofre; para refazer o login dela use --replace (o login novo substitui a cópia do cofre)`,
      );
    }
  }

  private childEnv(folder: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(this.deps.baseEnv)) {
      if (value === undefined || (ACCOUNT_SCOPED_ENV_VARS as readonly string[]).includes(name)) {
        continue;
      }
      env[name] = value;
    }
    env[CONFIG_DIR_ENV] = folder;
    return env;
  }

  private serviceFor(folder: string): string {
    return folderCredentialService(this.deps.slotService ?? SLOT_SERVICE, folder);
  }

  private async readCredential(folder: string): Promise<string | undefined> {
    const fromKeychain = await this.deps.keychain.read(this.serviceFor(folder), this.deps.keychainAccount);
    return fromKeychain ?? (await readCredentialsFile(join(folder, CREDENTIALS_FILE_NAME)));
  }

  /** Apaga a pasta temporária e o item de Keychain dela (nome calculado com o caminho como veio e como resolvido). */
  private async cleanup(folder: string): Promise<void> {
    try {
      const resolved = await realpath(folder).catch(() => folder);
      for (const candidate of new Set([folder, resolved])) {
        await this.deps.keychain.delete(this.serviceFor(candidate), this.deps.keychainAccount);
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }
}
