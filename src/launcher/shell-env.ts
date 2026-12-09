import { ACCOUNT_SCOPED_ENV_VARS, CONFIG_DIR_ENV } from "./constants.js";

/** Shell single quotes (POSIX): the value is never interpreted. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * Lines for `eval "$(cca env <account>)"`: exports CLAUDE_CONFIG_DIR (or removes it, for the default slot) and removes
 * the other inherited account variables, just like `cca run` does in the child process.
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
