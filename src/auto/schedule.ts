import { access, chmod, constants, mkdir, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { LAUNCHD_LABELS, Platform, type PlatformName, ScheduledJob } from "../core/platform.js";
import type { CommandRunner } from "./command-runner.js";
import {
  buildServiceUnit,
  buildTimerUnit,
  installUnits,
  lingerWarning,
  removeUnits,
  systemdJobUnits,
} from "./systemd.js";

export const LAUNCH_AGENT_LABEL = LAUNCHD_LABELS[ScheduledJob.Auto];
/**
 * launchd fires the job at this fixed interval; each run reads `nextCheckAt` from `auto-state.json` and either
 * measures or exits at once, so the real check interval adapts between `checkMinSeconds` and `checkMaxSeconds`
 * but never goes below this tick.
 */
export const DEFAULT_INTERVAL_SECONDS = 60;
export const MIN_INTERVAL_SECONDS = 30;
export const BASE_PATH_DIRS: readonly string[] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const PLIST_MODE = 0o644;

export interface PlistInput {
  readonly nodePath: string;
  readonly mainScript: string;
  readonly intervalSeconds: number;
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  /** cca variables passed on to the agent (only the ones you had set). */
  readonly extraEnv: Readonly<Record<string, string>>;
}

export function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Text of the launchd `.plist`. Only paths and numbers: no secret. */
export function buildPlist(input: PlistInput): string {
  const environment = {
    PATH: input.pathDirs.join(":"),
    ...input.extraEnv,
  };
  const environmentXml = Object.entries(environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const args = [input.nodePath, input.mainScript, "auto", "--apply", "--unattended", "--scheduled"]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>StartInterval</key>
  <integer>${input.intervalSeconds}</integer>
  <key>RunAtLoad</key>
  <false/>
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

export interface ScheduleContext {
  readonly commands: CommandRunner;
  readonly plistFile: string;
  readonly nodePath: string;
  readonly mainScript: string;
  readonly logFile: string;
  readonly uid: number;
  /** Default: macOS (launchd). On Linux the job is a systemd user timer written into `unitDir`. */
  readonly platform?: PlatformName;
  /** Linux: folder of the systemd user units. */
  readonly unitDir?: string;
  readonly extraEnv: Readonly<Record<string, string>>;
  /** Finds a program by name on the PATH; null = not found. */
  readonly resolveExecutable: (name: string) => Promise<string | null>;
  readonly fileExists: (file: string) => Promise<boolean>;
}

export interface ScheduleResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export async function installSchedule(
  context: ScheduleContext,
  options: {
    intervalSeconds: number;
    /** Program of a custom `notify.command`: a warning when it is not found. */
    notifyProgram: string | null;
    /** Programs that are used when present (e.g. `wa`): their folder goes into the PATH, silently if absent. */
    optionalPrograms?: readonly string[];
    claudeProgram: string;
  },
): Promise<ScheduleResult> {
  const messages: string[] = [];
  if (!(await context.fileExists(context.mainScript))) {
    return {
      ok: false,
      messages: [`Could not find ${context.mainScript}; run "pnpm build" before scheduling.`],
    };
  }
  const found: string[] = [];
  for (const [name, why] of [
    [options.claudeProgram, "measure usage"],
    ...(options.notifyProgram === null ? [] : [[options.notifyProgram, "send notifications"] as const]),
  ] as const) {
    const resolved = await context.resolveExecutable(name);
    if (resolved === null) {
      messages.push(`Warning: could not find "${name}" on the PATH; the schedule needs it to ${why}.`);
    } else {
      found.push(dirname(resolved));
    }
  }
  for (const name of options.optionalPrograms ?? []) {
    const resolved = await context.resolveExecutable(name);
    if (resolved !== null) found.push(dirname(resolved));
  }
  const pathDirs = [...new Set([...found, dirname(context.nodePath), ...BASE_PATH_DIRS])];
  if (context.platform === Platform.Linux) {
    return installAutoUnits(context, options.intervalSeconds, pathDirs, messages);
  }
  const plist = buildPlist({
    nodePath: context.nodePath,
    mainScript: context.mainScript,
    intervalSeconds: options.intervalSeconds,
    logFile: context.logFile,
    pathDirs,
    extraEnv: context.extraEnv,
  });
  await mkdir(dirname(context.plistFile), { recursive: true });
  await mkdir(dirname(context.logFile), { recursive: true, mode: 0o700 });
  await writeFile(context.plistFile, plist, { mode: PLIST_MODE });
  await chmod(context.plistFile, PLIST_MODE);
  const domain = `gui/${context.uid}`;
  try {
    // Reinstall: unload the previous version, if any (failing here is normal when it was not loaded).
    await context.commands.run("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`]).catch(() => "");
    await context.commands.run("launchctl", ["bootstrap", domain, context.plistFile]);
  } catch {
    return {
      ok: false,
      messages: [
        ...messages,
        `Wrote ${context.plistFile}, but launchctl refused to load it. Try: launchctl bootstrap ${domain} ${context.plistFile}`,
      ],
    };
  }
  messages.push(
    `Scheduled: every ${options.intervalSeconds} s cca runs "auto --apply --unattended --scheduled"; each run measures only when the adaptive check interval says it is due (${context.plistFile}). Log in ${context.logFile}.`,
  );
  return { ok: true, messages };
}

export const AUTO_RUN_ARGS: readonly string[] = ["auto", "--apply", "--unattended", "--scheduled"];

/** Linux: `cca-auto.service` (one run) fired by `cca-auto.timer` every interval. */
async function installAutoUnits(
  context: ScheduleContext,
  intervalSeconds: number,
  pathDirs: readonly string[],
  messages: string[],
): Promise<ScheduleResult> {
  const unitDir = context.unitDir;
  if (unitDir === undefined) throw new Error("the Linux schedule needs the systemd user folder");
  const units = systemdJobUnits[ScheduledJob.Auto];
  const outcome = await installUnits(context.commands, unitDir, {
    files: [
      {
        name: units.service,
        text: buildServiceUnit({
          description: "Claude Code Account Switcher: one auto-swap run",
          execArgs: [context.nodePath, context.mainScript, ...AUTO_RUN_ARGS],
          logFile: context.logFile,
          pathDirs,
          extraEnv: context.extraEnv,
          kind: "oneshot",
        }),
      },
      {
        name: units.timer,
        text: buildTimerUnit({
          description: "Claude Code Account Switcher: auto-swap schedule",
          service: units.service,
          firstRunSeconds: intervalSeconds,
          intervalSeconds,
        }),
      },
    ],
    enable: [units.timer],
    start: [units.timer],
  });
  if (!outcome.ok) return { ok: false, messages: [...messages, outcome.failure ?? ""] };
  messages.push(
    `Scheduled: every ${intervalSeconds} s cca runs "${AUTO_RUN_ARGS.join(" ")}"; each run measures only when the adaptive check interval says it is due (${units.timer} in ${unitDir}). Log in ${context.logFile}.`,
  );
  const linger = await lingerWarning(context.commands);
  if (linger !== null) messages.push(linger);
  return { ok: true, messages };
}

async function uninstallAutoUnits(context: ScheduleContext): Promise<ScheduleResult> {
  const unitDir = context.unitDir;
  if (unitDir === undefined) throw new Error("the Linux schedule needs the systemd user folder");
  const units = systemdJobUnits[ScheduledJob.Auto];
  const outcome = await removeUnits(context.commands, unitDir, [units.timer, units.service]);
  return {
    ok: true,
    messages: [
      `Removed ${units.timer} and ${units.service} from ${unitDir}.`,
      outcome.unloaded
        ? "Schedule stopped."
        : outcome.available
          ? `systemd did not have the schedule enabled (or refused to stop it). Check with: systemctl --user status ${units.timer}`
          : "systemd is not running here, so there was nothing to stop; only the unit files were removed.",
    ],
  };
}

export async function uninstallSchedule(context: ScheduleContext): Promise<ScheduleResult> {
  if (context.platform === Platform.Linux) return uninstallAutoUnits(context);
  const messages: string[] = [];
  const domain = `gui/${context.uid}`;
  let unloaded = true;
  try {
    await context.commands.run("launchctl", ["bootout", `${domain}/${LAUNCH_AGENT_LABEL}`]);
  } catch {
    unloaded = false;
    messages.push("launchctl did not have the schedule loaded (or refused to unload it).");
  }
  const existed = await context.fileExists(context.plistFile);
  await rm(context.plistFile, { force: true });
  messages.push(
    existed ? `Removed ${context.plistFile}.` : `There was no ${context.plistFile}; nothing to remove.`,
    unloaded ? "Schedule unloaded." : `Check with: launchctl print ${domain}/${LAUNCH_AGENT_LABEL}`,
  );
  return { ok: true, messages };
}

/** Looks for the program in the PATH folders (an absolute path is used as is, if executable). */
export function executableFinder(searchDirs: readonly string[]): (name: string) => Promise<string | null> {
  return async (name) => {
    const candidates = name.includes("/") ? [name] : searchDirs.map((dir) => join(dir, basename(name)));
    for (const candidate of candidates) {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        // next folder
      }
    }
    return null;
  };
}

export async function fileExistsAt(file: string): Promise<boolean> {
  try {
    await access(file, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}
