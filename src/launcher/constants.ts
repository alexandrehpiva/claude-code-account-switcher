/** Variável que aponta o Claude Code para a pasta de configuração (e, junto, o item do Keychain) de uma conta. */
export const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/**
 * Variáveis herdadas do ambiente do dono que tirariam a conta escolhida do controle do launcher.
 * São removidas do processo filho (nunca do ambiente do dono):
 * - CLAUDE_CONFIG_DIR: a conta de slot padrão não define a variável (E02/E09), então herdá-la mudaria o item do Keychain;
 * - CLAUDE_SECURESTORAGE_CONFIG_DIR: troca só a credencial, deixando a identidade de outra pasta (E15);
 * - CLAUDE_CODE_OAUTH_TOKEN e CLAUDE_CODE_OAUTH_REFRESH_TOKEN: token por processo vence a conta da pasta.
 */
export const ACCOUNT_SCOPED_ENV_VARS = [
  CONFIG_DIR_ENV,
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
] as const;

/** Urgência repassada ao escolhedor de conta (onda 1). */
export const LaunchUrgency = {
  Background: "background",
  Interactive: "interactive",
} as const;
export type LaunchUrgency = (typeof LaunchUrgency)[keyof typeof LaunchUrgency];

/** Como o VS Code abre o Claude Code, para a configuração por pasta. */
export const VscodeVia = {
  /** Painel gráfico da extensão: setting `claudeCode.environmentVariables`. */
  Panel: "panel",
  /** Terminal integrado: `claudeCode.useTerminal` + `terminal.integrated.env.osx`. */
  Terminal: "terminal",
} as const;
export type VscodeVia = (typeof VscodeVia)[keyof typeof VscodeVia];

export const VSCODE_ENV_VARIABLES_KEY = "claudeCode.environmentVariables";
export const VSCODE_USE_TERMINAL_KEY = "claudeCode.useTerminal";
export const VSCODE_TERMINAL_ENV_KEY = "terminal.integrated.env.osx";
export const VSCODE_SETTINGS_RELATIVE_PATH = [".vscode", "settings.json"] as const;

/** Código de saída convencional de shell para comando não encontrado. */
export const EXIT_COMMAND_NOT_FOUND = 127;
/** Base do código de saída convencional quando o filho morre por sinal (128 + número do sinal). */
export const EXIT_SIGNAL_BASE = 128;
