/** Variable that points Claude Code to an account's configuration folder (and, with it, its Keychain item on macOS or its `.credentials.json` on Linux). */
export const CONFIG_DIR_ENV = "CLAUDE_CONFIG_DIR";

/**
 * Variables inherited from the user's environment that would take the chosen account out of the launcher's control.
 * They are removed from the child process (never from the user's own environment):
 * - CLAUDE_CONFIG_DIR: the default-slot account does not set the variable, so inheriting it would change the Keychain item;
 * - CLAUDE_SECURESTORAGE_CONFIG_DIR: swaps only the credential, leaving the identity of another folder;
 * - CLAUDE_CODE_OAUTH_TOKEN and CLAUDE_CODE_OAUTH_REFRESH_TOKEN: a per-process token wins over the folder's account.
 */
export const ACCOUNT_SCOPED_ENV_VARS = [
  CONFIG_DIR_ENV,
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_REFRESH_TOKEN",
] as const;

/** Urgency passed to the account chooser. */
export const LaunchUrgency = {
  Background: "background",
  Interactive: "interactive",
} as const;
export type LaunchUrgency = (typeof LaunchUrgency)[keyof typeof LaunchUrgency];

/** How VS Code opens Claude Code, for the per-folder configuration. */
export const VscodeVia = {
  /** Extension's graphical panel: setting `claudeCode.environmentVariables`. */
  Panel: "panel",
  /** Integrated terminal: `claudeCode.useTerminal` + `terminal.integrated.env.osx` (`.linux` on Linux and WSL2). */
  Terminal: "terminal",
} as const;
export type VscodeVia = (typeof VscodeVia)[keyof typeof VscodeVia];

export const VSCODE_ENV_VARIABLES_KEY = "claudeCode.environmentVariables";
export const VSCODE_USE_TERMINAL_KEY = "claudeCode.useTerminal";
export const VSCODE_TERMINAL_ENV_KEY = "terminal.integrated.env.osx";
export const VSCODE_TERMINAL_ENV_KEY_LINUX = "terminal.integrated.env.linux";
export const VSCODE_SETTINGS_RELATIVE_PATH = [".vscode", "settings.json"] as const;

/** Conventional shell exit code for command not found. */
export const EXIT_COMMAND_NOT_FOUND = 127;
/** Base of the conventional exit code when the child dies from a signal (128 + signal number). */
export const EXIT_SIGNAL_BASE = 128;
