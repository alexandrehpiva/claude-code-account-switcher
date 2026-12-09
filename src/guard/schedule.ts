import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { BASE_PATH_DIRS, escapeXml, type ScheduleContext } from "../auto/schedule.js";
import { GUARD_INTERVAL_SECONDS, GUARD_LAUNCH_AGENT_LABEL } from "./constants.js";

const PLIST_MODE = 0o644;

export interface GuardPlistInput {
  readonly nodePath: string;
  readonly mainScript: string;
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  readonly extraEnv: Readonly<Record<string, string>>;
  /** Resolved `claude` binary on the PATH and the VS Code extensions folder: when one changes, it runs. */
  readonly watchPaths: readonly string[];
  readonly intervalSeconds: number;
}

/** Text of the guard's `.plist`: WatchPaths + StartInterval + RunAtLoad. Only paths and numbers: no secrets. */
export function buildGuardPlist(input: GuardPlistInput): string {
  const environment = { PATH: input.pathDirs.join(":"), ...input.extraEnv };
  const environmentXml = Object.entries(environment)
    .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n    <string>${escapeXml(value)}</string>`)
    .join("\n");
  const args = [input.nodePath, input.mainScript, "guard", "check"]
    .map((arg) => `    <string>${escapeXml(arg)}</string>`)
    .join("\n");
  const watch = input.watchPaths.map((path) => `    <string>${escapeXml(path)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${GUARD_LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WatchPaths</key>
  <array>
${watch}
  </array>
  <key>StartInterval</key>
  <integer>${input.intervalSeconds}</integer>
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

export interface GuardScheduleContext extends ScheduleContext {
  /** `~/.vscode/extensions`. */
  readonly extensionsDir: string;
  /** Resolves a symbolic link (the `claude` on the PATH is usually a link to `versions/<v>`). */
  readonly resolvePath: (file: string) => Promise<string>;
}

export interface GuardScheduleResult {
  readonly ok: boolean;
  readonly messages: readonly string[];
}

export async function installGuardSchedule(
  context: GuardScheduleContext,
  options: {
    claudeProgram: string;
    /** Program of a custom `notify.command`: a warning when it is not found. */
    notifyProgram: string | null;
    /** Programs used when present (e.g. `wa`): their folder goes into the PATH, silently if absent. */
    optionalPrograms?: readonly string[];
  },
): Promise<GuardScheduleResult> {
  const messages: string[] = [];
  if (!(await context.fileExists(context.mainScript))) {
    return {
      ok: false,
      messages: [`Could not find ${context.mainScript}; run "pnpm build" before scheduling.`],
    };
  }
  const watchPaths: string[] = [];
  const pathDirs: string[] = [];
  const claudeOnPath = await context.resolveExecutable(options.claudeProgram);
  if (claudeOnPath === null) {
    messages.push(
      `Warning: could not find "${options.claudeProgram}" on the PATH; the guard would only watch the extensions folder.`,
    );
  } else {
    const resolved = await context.resolvePath(claudeOnPath).catch(() => claudeOnPath);
    // The versions folder changes when a new version is installed; the old binary itself does not change.
    watchPaths.push(...new Set([dirname(resolved), resolved, claudeOnPath]));
    pathDirs.push(dirname(claudeOnPath));
  }
  watchPaths.push(context.extensionsDir);
  if (options.notifyProgram !== null) {
    const notify = await context.resolveExecutable(options.notifyProgram);
    if (notify === null) {
      messages.push(
        `Warning: could not find "${options.notifyProgram}" on the PATH; the guard needs it to send notifications.`,
      );
    } else {
      pathDirs.push(dirname(notify));
    }
  }
  for (const name of options.optionalPrograms ?? []) {
    const resolved = await context.resolveExecutable(name);
    if (resolved !== null) pathDirs.push(dirname(resolved));
  }
  const plist = buildGuardPlist({
    nodePath: context.nodePath,
    mainScript: context.mainScript,
    logFile: context.logFile,
    pathDirs: [...new Set([...pathDirs, dirname(context.nodePath), ...BASE_PATH_DIRS])],
    extraEnv: context.extraEnv,
    watchPaths,
    intervalSeconds: GUARD_INTERVAL_SECONDS,
  });
  await mkdir(dirname(context.plistFile), { recursive: true });
  await mkdir(dirname(context.logFile), { recursive: true, mode: 0o700 });
  await writeFile(context.plistFile, plist, { mode: PLIST_MODE });
  await chmod(context.plistFile, PLIST_MODE);
  const domain = `gui/${context.uid}`;
  try {
    await context.commands
      .run("launchctl", ["bootout", `${domain}/${GUARD_LAUNCH_AGENT_LABEL}`])
      .catch(() => "");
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
    `Guard scheduled: runs "guard check" at login, every ${GUARD_INTERVAL_SECONDS} s and when ${watchPaths.join(" or ")} changes. Log at ${context.logFile}.`,
  );
  return { ok: true, messages };
}

export async function uninstallGuardSchedule(context: GuardScheduleContext): Promise<GuardScheduleResult> {
  const messages: string[] = [];
  const domain = `gui/${context.uid}`;
  let unloaded = true;
  try {
    await context.commands.run("launchctl", ["bootout", `${domain}/${GUARD_LAUNCH_AGENT_LABEL}`]);
  } catch {
    unloaded = false;
    messages.push("launchctl did not have the guard loaded (or refused to unload it).");
  }
  const existed = await context.fileExists(context.plistFile);
  await rm(context.plistFile, { force: true });
  messages.push(
    existed ? `Removed ${context.plistFile}.` : `${context.plistFile} did not exist; nothing to remove.`,
    unloaded ? "Guard unloaded." : `Check with: launchctl print ${domain}/${GUARD_LAUNCH_AGENT_LABEL}`,
  );
  return { ok: true, messages };
}
