import { homedir } from "node:os";
import { join } from "node:path";

/** Environment variables that redirect state to a lab (sandbox) setup. No other code reads process.env directly. */
export interface CcaEnv {
  /** cca state folder (registry, policy, reservations, file vault, journal). Defaults to ~/.claude-accounts. */
  CCA_HOME?: string;
  /** "keychain" (the platform's real login store: the macOS Keychain, or Claude Code's credentials files on Linux) or "file" (lab/sandbox). Defaults to "keychain". */
  CCA_KEYCHAIN_BACKEND?: string;
  /** Folder where the "file" backend stores fake items. Defaults to <CCA_HOME>/lab-keychain. */
  CCA_LAB_KEYCHAIN_DIR?: string;
  /** "Home" folder used to locate the default slot's ~/.claude.json. Defaults to homedir(). */
  CCA_USER_HOME?: string;
  /** List of executable folders (read-only), used to find `wa` and `claude` when scheduling auto-swap. */
  PATH?: string;
  /** Linux: base of the systemd user folder. Honoured only when `CCA_USER_HOME` is not set, so a sandboxed home never reaches the real one. */
  XDG_CONFIG_HOME?: string;
  /**
   * Tests and lab runs only: makes `cca router serve` forward to this local fake Anthropic instead of the real one.
   * Accepted only as an `http` address on a loopback host, and never passed to the launchd agent.
   */
  CCA_ROUTER_UPSTREAM_URL?: string;
}

export interface CcaPaths {
  readonly home: string;
  readonly userHome: string;
  readonly registryFile: string;
  readonly policyFile: string;
  readonly reservationsFile: string;
  /** Automatic decision events (JSONL, no secrets), for an assistant to read. */
  readonly eventsFile: string;
  /** Authorization and parameters for unattended auto-swap (`cca auto enable`). */
  readonly autoConfigFile: string;
  /** Modes and variants of auto-swap (`auto-modes.json`, own file so an older `cca` keeps reading `auto.json`). */
  readonly autoModesFile: string;
  /** Auto-swap memory: last swap, notification already sent, failure already reported. */
  readonly autoStateFile: string;
  /** The priority in force (`cca priority start`): one account kept in the slot until a deadline. Removed when it ends. */
  readonly priorityFile: string;
  /** How the last priority ended (account, instant, reason); kept apart so that the priority file can go away. */
  readonly priorityLastEndFile: string;
  /** Short per-account measurement history (6 h, ids and percentages only), used to estimate the consumption rate for auto-swap. */
  readonly usageHistoryFile: string;
  /** Claude Code sessions a hook saw stop on a limit, waiting to be woken (`cca wake`). Ids, folders and times only. */
  readonly stalledSessionsFile: string;
  /** Linux: folder of the systemd user units (`<config>/systemd/user`). */
  readonly systemdUserDir: string;
  /** Linux: where `cca`'s own vault items and backups live, one `0600` file each in a `0700` folder. */
  readonly vaultDir: string;
  /** Output of scheduled runs (launchd or systemd stdout/stderr). */
  readonly autoLogFile: string;
  /** launchd user agent that runs auto-swap. */
  readonly launchAgentFile: string;
  /** Guard state: Claude Code versions already checked, pause, notifications and self-repairs already done. */
  readonly guardStateFile: string;
  /** Output of the guard's scheduled runs. */
  readonly guardLogFile: string;
  /** launchd user agent that runs the guard. */
  readonly guardLaunchAgentFile: string;
  /** Folder with the log of each self-repair (`heal-<version>.log`). */
  readonly guardHealDir: string;
  /** Port of the local router (`cca router`). */
  readonly routerConfigFile: string;
  /** What `cca router status` shows: pid, port, start and last decision. */
  readonly routerStateFile: string;
  /** One line per router decision (JSONL, no headers, bodies or tokens). */
  readonly routerLogFile: string;
  /** Output of the router process under launchd (stdout/stderr). */
  readonly routerLaunchdLogFile: string;
  /** launchd user agent that keeps the router running. */
  readonly routerLaunchAgentFile: string;
  /** How settings.json was before `cca router install` (so the uninstall can restore it). */
  readonly routerInstallStateFile: string;
  /** Incremental cache of `cca usage tokens`: counters per slot, model and account, never conversation content. */
  readonly usageCacheFile: string;
  readonly journalDir: string;
  readonly backupDir: string;
  readonly labKeychainDir: string;
  /** ~/.claude.json of the default slot (no CLAUDE_CONFIG_DIR). */
  readonly defaultClaudeJson: string;
  /** Linux: the default login of Claude Code, `~/.claude/.credentials.json` (where macOS has the Keychain item). */
  readonly slotCredentialsFile: string;
}

export function resolvePaths(env: CcaEnv = process.env as CcaEnv): CcaPaths {
  const userHome = env.CCA_USER_HOME ?? homedir();
  const home = env.CCA_HOME ?? join(userHome, ".claude-accounts");
  const configBase =
    env.CCA_USER_HOME === undefined && env.XDG_CONFIG_HOME !== undefined && env.XDG_CONFIG_HOME !== ""
      ? env.XDG_CONFIG_HOME
      : join(userHome, ".config");
  return {
    home,
    userHome,
    systemdUserDir: join(configBase, "systemd", "user"),
    vaultDir: join(home, "vault"),
    registryFile: join(home, "accounts.json"),
    policyFile: join(home, "policy.json"),
    reservationsFile: join(home, "reservations.json"),
    eventsFile: join(home, "events.jsonl"),
    autoConfigFile: join(home, "auto.json"),
    autoModesFile: join(home, "auto-modes.json"),
    autoStateFile: join(home, "auto-state.json"),
    priorityFile: join(home, "priority.json"),
    priorityLastEndFile: join(home, "priority-last-end.json"),
    usageHistoryFile: join(home, "usage-history.json"),
    stalledSessionsFile: join(home, "stalled-sessions.json"),
    autoLogFile: join(home, "auto.log"),
    launchAgentFile: join(userHome, "Library", "LaunchAgents", "com.claude-accounts.auto.plist"),
    guardStateFile: join(home, "guard.json"),
    guardLogFile: join(home, "guard.log"),
    guardLaunchAgentFile: join(userHome, "Library", "LaunchAgents", "com.claude-accounts.guard.plist"),
    guardHealDir: join(home, "guard-heal"),
    routerConfigFile: join(home, "router.json"),
    routerStateFile: join(home, "router-state.json"),
    routerLogFile: join(home, "router.log"),
    routerLaunchdLogFile: join(home, "router.launchd.log"),
    routerLaunchAgentFile: join(userHome, "Library", "LaunchAgents", "com.claude-accounts.router.plist"),
    routerInstallStateFile: join(home, "router-install-state.json"),
    usageCacheFile: join(home, "usage-tokens.json"),
    journalDir: join(home, "journal"),
    backupDir: join(home, "backups"),
    labKeychainDir: env.CCA_LAB_KEYCHAIN_DIR ?? join(home, "lab-keychain"),
    defaultClaudeJson: join(userHome, ".claude.json"),
    slotCredentialsFile: join(userHome, ".claude", ".credentials.json"),
  };
}

export function keychainBackendName(env: CcaEnv = process.env as CcaEnv): "keychain" | "file" {
  return env.CCA_KEYCHAIN_BACKEND === "file" ? "file" : "keychain";
}

/** PATH folders, in order. */
export function searchPathOf(env: CcaEnv = process.env as CcaEnv): readonly string[] {
  return (env.PATH ?? "").split(":").filter((entry) => entry !== "");
}
