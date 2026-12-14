import { isAbsolute, join, resolve } from "node:path";
import { Platform, type PlatformName } from "../core/platform.js";
import type { AccountRecord } from "../core/types.js";
import { ACCOUNT_SCOPED_ENV_VARS, CONFIG_DIR_ENV } from "./constants.js";
import { LauncherError } from "./errors.js";

export type BaseEnv = Readonly<Record<string, string | undefined>>;

export interface AccountEnvironment {
  /** Complete environment for the child process. */
  readonly env: Record<string, string>;
  /** Value of CLAUDE_CONFIG_DIR, or null when the account is the default-slot one (variable absent). */
  readonly configDir: string | null;
  /** Short warnings for the user. */
  readonly warnings: readonly string[];
}

/** Expands `~` and checks that the account folder is absolute. Returns null for the default slot. */
export function resolveConfigDir(account: AccountRecord, userHome: string): string | null {
  if (account.configDir === null) return null;
  const raw = account.configDir;
  const expanded = raw === "~" ? userHome : raw.startsWith("~/") ? join(userHome, raw.slice(2)) : raw;
  if (!isAbsolute(expanded)) {
    throw new LauncherError(
      `The folder of account "${account.id}" is not an absolute path. Fix the registry.`,
    );
  }
  return resolve(expanded);
}

/**
 * Builds the account environment. A default-slot account does NOT set CLAUDE_CONFIG_DIR: the `~/.claude` path set
 * explicitly uses a different Keychain item (macOS) or identity file (Linux) than the slot without the variable (derived from the code, not proven).
 */
export function buildAccountEnvironment(
  account: AccountRecord,
  baseEnv: BaseEnv,
  userHome: string,
  platform: PlatformName = Platform.Macos,
): AccountEnvironment {
  const configDir = resolveConfigDir(account, userHome);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if ((ACCOUNT_SCOPED_ENV_VARS as readonly string[]).includes(name)) continue;
    env[name] = value;
  }
  const warnings: string[] = [];
  if (configDir !== null) {
    env[CONFIG_DIR_ENV] = configDir;
    if (configDir === resolve(userHome, ".claude")) {
      warnings.push(
        platform === Platform.Linux
          ? `Account "${account.id}" points to ~/.claude explicitly. Claude Code then keeps its identity in ~/.claude/.claude.json, not in ~/.claude.json like the default slot (derived from the code, not proven). For the default slot, register the account without a folder.`
          : `Account "${account.id}" points to ~/.claude explicitly. That uses a different Keychain item than the default slot (derived from the code, not proven). For the default slot, register the account without a folder.`,
      );
    }
  }
  return { env, configDir, warnings };
}
