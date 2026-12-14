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

/** Login subcommand of `claude` 2.1.332 (`claude auth login --help`). */
export const LOGIN_ARGS = ["auth", "login"] as const;
export const LOGIN_FOLDER_PREFIX = "login-";

/** Runs the login with inherited stdio (you complete it in the browser). Compatible with the launcher's `ProcessRunner`. */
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
  /** Your environment; account-scoped variables are removed from the child process. */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand?: string;
  readonly slotService?: string;
}

/** What a login produced. Secrets: keep it in memory, never log it. */
export interface AcquiredLogin {
  readonly credential: string;
  readonly identity: Record<string, unknown>;
}

const MAX_EMAIL_LENGTH = 254;

/**
 * Why `email` cannot be passed to `claude auth login --email`, or null when it can: one `@` with text on both sides,
 * no spaces or control characters, no leading `-` (it would be read as another option), not longer than an address
 * can be. It checks the shape only; it does not look for a mailbox.
 */
export function emailProblem(email: string): string | null {
  if (email.startsWith("-")) return "the e-mail cannot start with a dash";
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) return "the e-mail has an invalid length";
  for (const char of email) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 32 || code === 127 || (code >= 128 && code <= 159)) {
      return "the e-mail cannot have spaces or control characters";
    }
  }
  const parts = email.split("@");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "" || !(parts[1] ?? "").includes(".")) {
    return "the e-mail must look like name@domain";
  }
  return null;
}

/** The arguments of `claude auth login` for these options. */
export function loginArgs(options: { email?: string | undefined; sso?: boolean | undefined }): string[] {
  if (options.email !== undefined) {
    const problem = emailProblem(options.email);
    if (problem !== null) throw new SwapRefusedError(`${problem}; nothing was started`);
  }
  return [
    ...LOGIN_ARGS,
    ...(options.email === undefined ? [] : ["--email", options.email]),
    ...(options.sso === true ? ["--sso"] : []),
  ];
}

/** The environment of a login process: yours, without the account variables, pointing at its own folder. */
export function childEnv(
  baseEnv: Readonly<Record<string, string | undefined>>,
  folder: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined || (ACCOUNT_SCOPED_ENV_VARS as readonly string[]).includes(name)) {
      continue;
    }
    env[name] = value;
  }
  env[CONFIG_DIR_ENV] = folder;
  return env;
}

export interface LoginOptions {
  readonly label: string | null;
  readonly replace: boolean;
  readonly email?: string;
  readonly sso?: boolean;
}

/**
 * Independent login into the vault: runs `claude auth login` in a dedicated temporary cca configuration folder
 * (its own CLAUDE_CONFIG_DIR), reads the credential and `oauthAccount` from that folder, stores them in the vault,
 * then deletes the folder and the Keychain item carrying its suffix. The login is fresh, so the account gets its own
 * refresh token and nowhere else shares it (one live holder per credential).
 */
export class VaultLogin {
  constructor(private readonly deps: VaultLoginDeps) {}

  async login(id: AccountId, options: LoginOptions): Promise<ImportResult> {
    loginArgs(options); // refuses a bad e-mail before anything is created
    await this.assertCanLogin(id, options.replace);
    const redactor = new Redactor();
    try {
      const acquired = await this.acquire(options);
      redactor.add(collectSecrets(acquired.credential, acquired.identity));
      return await this.deps.vault.recordLogin(
        id,
        acquired.credential,
        acquired.identity,
        options.label,
        options.replace,
      );
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        throw new SwapRefusedError(redactor.apply(error.message), error.code);
      }
      throw error;
    }
  }

  /**
   * Runs the login in its own temporary folder and returns what it produced, WITHOUT storing it: the credential and
   * the identity are in memory only, and the folder and its Keychain item are deleted before returning. `login` is
   * this plus the vault write; an app that wants to verify something first (a second login of the same account)
   * calls this and stores afterwards.
   */
  async acquire(options: Pick<LoginOptions, "email" | "sso">): Promise<AcquiredLogin> {
    const { paths } = this.deps;
    await mkdir(paths.home, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(paths.home, LOGIN_FOLDER_PREFIX));
    const redactor = new Redactor();
    try {
      const exitCode = await this.deps.runner.run({
        command: this.deps.claudeCommand ?? "claude",
        args: loginArgs(options),
        env: childEnv(this.deps.baseEnv, folder),
        cwd: folder,
      });
      if (exitCode !== 0) {
        throw new SwapRefusedError(`the claude login exited with code ${exitCode}; nothing was stored`);
      }
      const credential = await this.readCredential(folder);
      const identity = (await readOauthAccount(join(folder, ".claude.json"))).oauthAccount;
      if (credential === undefined || identity === undefined) {
        throw new SwapRefusedError(
          "the login finished, but the credential and identity were not found in the temporary folder; nothing was stored",
        );
      }
      redactor.add(collectSecrets(credential, identity));
      return { credential, identity };
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        throw new SwapRefusedError(redactor.apply(error.message), error.code);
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
        `account ${id} is already in the vault; to redo its login use --replace (the new login replaces the vault copy)`,
      );
    }
  }

  private serviceFor(folder: string): string {
    return folderCredentialService(this.deps.slotService ?? SLOT_SERVICE, folder);
  }

  private async readCredential(folder: string): Promise<string | undefined> {
    const fromKeychain = await this.deps.keychain.read(this.serviceFor(folder), this.deps.keychainAccount);
    return fromKeychain ?? (await readCredentialsFile(join(folder, CREDENTIALS_FILE_NAME)));
  }

  /** Deletes the temporary folder and its Keychain item (name computed from the path both as given and as resolved). */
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
