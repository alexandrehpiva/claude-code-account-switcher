import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { CommandRunner } from "../auto/command-runner.js";
import { BASE_PATH_DIRS, escapeXml } from "../auto/schedule.js";
import {
  assertSystemdUser,
  buildServiceUnit,
  installUnits,
  removeUnits,
  systemctl,
  systemdJobUnits,
} from "../auto/systemd.js";
import type { CcaPaths } from "../core/paths.js";
import { Platform, type PlatformName, ScheduledJob } from "../core/platform.js";
import { installedMarkerFile } from "../core/schedule-files.js";
import { UserFacingError } from "../registry/user-error.js";
import { ROUTER_LAUNCH_AGENT_LABEL } from "./constants.js";
import { RouterConfigStore } from "./router-config.js";
import type { RouterProbe } from "./router-probe.js";

const PLIST_MODE = 0o644;
const PRIVATE_DIR_MODE = 0o700;
export const ROUTER_START_WAIT_MS = 10_000;
const ROUTER_START_POLL_MS = 250;

export class RouterServiceError extends UserFacingError {}

export interface RouterPlistInput {
  readonly nodePath: string;
  readonly mainScript: string;
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  /** cca variables passed on to the service (only the ones that were set). */
  readonly extraEnv: Readonly<Record<string, string>>;
}

/** The router `.plist`: KeepAlive + RunAtLoad. Paths only: no secret. */
export function buildRouterPlist(input: RouterPlistInput): string {
  const environment = { PATH: input.pathDirs.join(":"), ...input.extraEnv };
  const environmentXml = Object.entries(environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const args = [input.nodePath, input.mainScript, "router", "serve"]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${ROUTER_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escapeXml(input.logFile)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(input.logFile)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${environmentXml}
  </dict>
</dict>
</plist>
`;
}

export interface RouterServiceDeps {
  readonly paths: CcaPaths;
  readonly commands: CommandRunner;
  readonly probe: RouterProbe;
  readonly nodePath: string;
  /** `dist/cli/main.js`. */
  readonly mainScript: string;
  readonly uid: number;
  /** Default: macOS (launchd). On Linux the router is a systemd user service with `Restart=always`. */
  readonly platform?: PlatformName;
  readonly extraEnv: Readonly<Record<string, string>>;
  readonly fileExists: (file: string) => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Monotonic clock in ms, for the wait limit. */
  readonly nowMs: () => number;
}

/** Installs, starts, stops and checks the router through launchd (macOS) or a systemd user service (Linux). Never touches `settings.json` (that is `RouterSettings`). */
export class RouterService {
  readonly config: RouterConfigStore;

  constructor(private readonly deps: RouterServiceDeps) {
    this.config = new RouterConfigStore(deps.paths.routerConfigFile);
  }

  private get linux(): boolean {
    return this.deps.platform === Platform.Linux;
  }

  private get domain(): string {
    return `gui/${this.deps.uid}`;
  }

  private get target(): string {
    return `${this.domain}/${ROUTER_LAUNCH_AGENT_LABEL}`;
  }

  async isUp(): Promise<boolean> {
    return (await this.deps.probe.health((await this.config.load()).port)).up;
  }

  async isScheduled(): Promise<boolean> {
    return this.deps.fileExists(
      installedMarkerFile(this.deps.paths, this.deps.platform ?? Platform.Macos, ScheduledJob.Router),
    );
  }

  /** Writes the plist and loads it into launchd (reloads when it was already loaded). */
  async install(): Promise<string[]> {
    const { paths } = this.deps;
    if (!(await this.deps.fileExists(this.deps.mainScript))) {
      throw new RouterServiceError(
        `I could not find ${this.deps.mainScript}; run "pnpm build" before installing the router.`,
      );
    }
    const config = await this.config.load();
    const pathDirs = [...new Set([dirname(this.deps.nodePath), ...BASE_PATH_DIRS])];
    if (this.linux) return this.installUnit(config.port, pathDirs);
    const plist = buildRouterPlist({
      nodePath: this.deps.nodePath,
      mainScript: this.deps.mainScript,
      logFile: paths.routerLaunchdLogFile,
      pathDirs,
      extraEnv: this.deps.extraEnv,
    });
    await mkdir(dirname(paths.routerLaunchAgentFile), { recursive: true });
    await mkdir(dirname(paths.routerLaunchdLogFile), { recursive: true, mode: PRIVATE_DIR_MODE });
    await writeFile(paths.routerLaunchAgentFile, plist, { mode: PLIST_MODE });
    await chmod(paths.routerLaunchAgentFile, PLIST_MODE);
    await this.deps.commands.run("launchctl", ["bootout", this.target]).catch(() => "");
    try {
      await this.deps.commands.run("launchctl", ["bootstrap", this.domain, paths.routerLaunchAgentFile]);
    } catch {
      throw new RouterServiceError(
        `I wrote ${paths.routerLaunchAgentFile}, but launchctl refused to load it. Try: launchctl bootstrap ${this.domain} ${paths.routerLaunchAgentFile}`,
      );
    }
    return [
      `Router scheduled (${ROUTER_LAUNCH_AGENT_LABEL}): it starts at login and launchd restarts it if it dies.`,
      `Port ${config.port}. Decision log at ${paths.routerLogFile}.`,
    ];
  }

  /** Linux: writes `cca-router.service` (always restarted by systemd) and starts it. */
  private async installUnit(port: number, pathDirs: readonly string[]): Promise<string[]> {
    const { paths } = this.deps;
    await mkdir(dirname(paths.routerLaunchdLogFile), { recursive: true, mode: PRIVATE_DIR_MODE });
    const unit = systemdJobUnits[ScheduledJob.Router].service;
    const outcome = await installUnits(this.deps.commands, paths.systemdUserDir, {
      files: [
        {
          name: unit,
          text: buildServiceUnit({
            description: "Claude Code Account Switcher: local router",
            execArgs: [this.deps.nodePath, this.deps.mainScript, "router", "serve"],
            logFile: paths.routerLaunchdLogFile,
            pathDirs,
            extraEnv: this.deps.extraEnv,
            kind: "simple",
          }),
        },
      ],
      enable: [unit],
      start: [unit],
    });
    if (!outcome.ok) throw new RouterServiceError(outcome.failure ?? "systemctl refused to start the router");
    return [
      `Router scheduled (${unit}): it starts with your user services and systemd restarts it if it dies.`,
      `Port ${port}. Decision log at ${paths.routerLogFile}.`,
    ];
  }

  /** Waits for the router to answer (up to 10 s). Throws with a clear text when it does not come up. */
  async waitUntilUp(): Promise<void> {
    const startedAt = this.deps.nowMs();
    while (this.deps.nowMs() - startedAt < ROUTER_START_WAIT_MS) {
      if (await this.isUp()) return;
      await this.deps.sleep(ROUTER_START_POLL_MS);
    }
    throw new RouterServiceError(
      `The router did not answer within ${ROUTER_START_WAIT_MS / 1000} s. Check the log at ${this.deps.paths.routerLaunchdLogFile} and run \`cca router status\`.`,
    );
  }

  /** Unloads the service and deletes the plist. */
  async uninstall(): Promise<string[]> {
    const { paths } = this.deps;
    if (this.linux) {
      const unit = systemdJobUnits[ScheduledJob.Router].service;
      const outcome = await removeUnits(this.deps.commands, paths.systemdUserDir, [unit]);
      return [
        `Removed ${unit} from ${paths.systemdUserDir}.`,
        outcome.unloaded
          ? "Router stopped."
          : outcome.available
            ? `systemd did not have the router enabled. Check with: systemctl --user status ${unit}`
            : "systemd is not running here, so there was nothing to stop; only the unit file was removed.",
      ];
    }
    let unloaded = true;
    try {
      await this.deps.commands.run("launchctl", ["bootout", this.target]);
    } catch {
      unloaded = false;
    }
    const existed = await this.deps.fileExists(paths.routerLaunchAgentFile);
    await rm(paths.routerLaunchAgentFile, { force: true });
    return [
      existed
        ? `Removed ${paths.routerLaunchAgentFile}.`
        : `There was no ${paths.routerLaunchAgentFile}; nothing to remove.`,
      unloaded
        ? "Router unloaded."
        : `launchctl did not have the router loaded. Check with: launchctl print ${this.target}`,
    ];
  }

  /** Starts the service: restarts what is already scheduled, or schedules it the first time. */
  async start(): Promise<string[]> {
    if (!(await this.isScheduled())) return this.install();
    if (this.linux) {
      try {
        await assertSystemdUser(this.deps.commands);
        await systemctl(this.deps.commands, ["restart", systemdJobUnits[ScheduledJob.Router].service]);
        return ["Router restarted by systemd."];
      } catch {
        return this.install();
      }
    }
    try {
      await this.deps.commands.run("launchctl", ["kickstart", "-k", this.target]);
      return ["Router restarted by launchd."];
    } catch {
      return this.install();
    }
  }

  /** Stops the service now. The schedule stays and it comes back at the next login. */
  async stop(): Promise<string[]> {
    if (this.linux) {
      try {
        await systemctl(this.deps.commands, ["stop", systemdJobUnits[ScheduledJob.Router].service]);
      } catch {
        return ["systemd did not have the router running; nothing to stop."];
      }
      return [
        "Router stopped. The unit stays enabled and it starts again with your next user session.",
        "Warning: while it is stopped, every Claude Code session pointed at it fails to connect. To leave for good: cca router uninstall.",
      ];
    }
    try {
      await this.deps.commands.run("launchctl", ["bootout", this.target]);
    } catch {
      return ["launchctl did not have the router loaded; nothing to stop."];
    }
    return [
      "Router stopped. The schedule stays and it starts again at the next login.",
      "Warning: while it is stopped, every Claude Code session pointed at it fails to connect. To leave for good: cca router uninstall.",
    ];
  }
}
