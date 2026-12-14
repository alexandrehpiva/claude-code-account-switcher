import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, KeychainPort } from "../core/types.js";
import { readOauthAccount } from "./claude-json.js";
import { SLOT_SERVICE } from "./constants.js";
import { SwapRefusedError } from "./errors.js";
import { folderCredentialService } from "./identity.js";
import { childEnv, type LoginProcessRunner, loginArgs } from "./vault-login.js";

/** Folder, under the cca state folder, that holds the measurement logins cca made itself. */
export const MEASURE_FOLDER = "measure";

export interface MeasurementLoginDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly runner: LoginProcessRunner;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand?: string;
  readonly slotService?: string;
}

export interface MeasurementLoginResult {
  readonly folder: string;
  /** The `oauthAccount` block the login wrote. Personal data: read it, never log it. */
  readonly identity: Record<string, unknown>;
}

/**
 * A second, independent login of an account, kept in a folder of its own, so `cca status --live` can measure the
 * account while its main login is parked in the vault (`CLAUDE_CONFIG_DIR=<folder> claude -p /usage`). The folder is
 * `<cca home>/measure/<id>-<random>`, created by cca, so cca knows it owns it and may delete it later; a folder
 * somewhere else is never deleted.
 */
export class MeasurementLogin {
  constructor(private readonly deps: MeasurementLoginDeps) {}

  /** Whether `folder` is one cca made (inside its own measurement folder). */
  isOwned(folder: string): boolean {
    const root = join(resolve(this.deps.paths.home), MEASURE_FOLDER);
    const inside = relative(root, resolve(folder));
    return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
  }

  /** Runs the login in a new folder. On any failure the folder and its Keychain item are deleted before the error goes up. */
  async login(
    id: AccountId,
    options: { email?: string | undefined; sso?: boolean | undefined },
  ): Promise<MeasurementLoginResult> {
    const root = join(this.deps.paths.home, MEASURE_FOLDER);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(root, `${id}-`));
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
      const identity = (await readOauthAccount(join(folder, ".claude.json"))).oauthAccount;
      if (identity === undefined) {
        throw new SwapRefusedError("the login finished, but no identity was found in its folder");
      }
      return { folder, identity };
    } catch (error) {
      await this.discard(folder);
      throw error;
    }
  }

  /**
   * Deletes a measurement folder cca made and the Keychain item Claude Code named after it. Anything else is left
   * alone, and so is a symbolic link (the folder itself or the measurement folder above it): following one would
   * delete, or look up the Keychain item of, something that is not cca's.
   */
  async discard(folder: string): Promise<boolean> {
    if (!this.isOwned(folder)) return false;
    const root = await lstat(join(this.deps.paths.home, MEASURE_FOLDER)).catch(() => null);
    const info = await lstat(folder).catch(() => null);
    if (root?.isSymbolicLink() === true || info?.isSymbolicLink() === true) return false;
    try {
      const resolved = await realpath(folder).catch(() => resolve(folder));
      for (const candidate of new Set([folder, resolve(folder), resolved])) {
        await this.deps.keychain.delete(
          folderCredentialService(this.deps.slotService ?? SLOT_SERVICE, candidate),
          this.deps.keychainAccount,
        );
      }
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
    return true;
  }
}
