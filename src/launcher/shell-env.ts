import { ACCOUNT_SCOPED_ENV_VARS, CONFIG_DIR_ENV } from "./constants.js";

/** Aspas simples de shell (POSIX): o valor nunca é interpretado. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Linhas para `eval "$(cca env <conta>)"`: exporta CLAUDE_CONFIG_DIR (ou o remove, no slot padrão) e remove as
 * demais variáveis de conta herdadas, igual ao que `cca run` faz no processo filho.
 */
export function renderShellEnv(configDir: string | null): string {
  const lines: string[] = [];
  for (const name of ACCOUNT_SCOPED_ENV_VARS) {
    if (name === CONFIG_DIR_ENV && configDir !== null) {
      lines.push(`export ${CONFIG_DIR_ENV}=${shellQuote(configDir)}`);
    } else {
      lines.push(`unset ${name}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
