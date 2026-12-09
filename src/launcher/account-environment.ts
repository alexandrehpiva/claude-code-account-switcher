import { isAbsolute, join, resolve } from "node:path";
import type { AccountRecord } from "../core/types.js";
import { ACCOUNT_SCOPED_ENV_VARS, CONFIG_DIR_ENV } from "./constants.js";
import { LauncherError } from "./errors.js";

export type BaseEnv = Readonly<Record<string, string | undefined>>;

export interface AccountEnvironment {
  /** Ambiente completo para o processo filho. */
  readonly env: Record<string, string>;
  /** Valor de CLAUDE_CONFIG_DIR, ou null quando a conta é a do slot padrão (variável ausente). */
  readonly configDir: string | null;
  /** Avisos curtos em português para o dono. */
  readonly warnings: readonly string[];
}

/** Expande `~` e valida que a pasta da conta é absoluta. Devolve null para o slot padrão. */
export function resolveConfigDir(account: AccountRecord, userHome: string): string | null {
  if (account.configDir === null) return null;
  const raw = account.configDir;
  const expanded = raw === "~" ? userHome : raw.startsWith("~/") ? join(userHome, raw.slice(2)) : raw;
  if (!isAbsolute(expanded)) {
    throw new LauncherError(
      `A pasta da conta "${account.id}" não é um caminho absoluto. Corrija o registro.`,
    );
  }
  return resolve(expanded);
}

/**
 * Monta o ambiente da conta. Conta de slot padrão NÃO define CLAUDE_CONFIG_DIR: o caminho `~/.claude`
 * definido explicitamente usa outro item do Keychain que o do slot sem variável (E02/E09, derivado).
 */
export function buildAccountEnvironment(
  account: AccountRecord,
  baseEnv: BaseEnv,
  userHome: string,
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
        `A conta "${account.id}" aponta para ~/.claude de forma explícita. Isso usa outro item do Keychain que o slot padrão (derivado do código, não provado). Para o slot padrão, registre a conta sem pasta.`,
      );
    }
  }
  return { env, configDir, warnings };
}
