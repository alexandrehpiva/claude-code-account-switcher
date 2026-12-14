import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { ScheduledJob, SYSTEMD_UNIT_NAMES } from "../core/platform.js";
import { UserFacingError } from "../registry/user-error.js";
import type { CommandRunner } from "./command-runner.js";

const UNIT_FILE_MODE = 0o644;
const FIRST_CONTROL_CHARACTER = 0x20;
const DELETE_CHARACTER = 0x7f;
const MAIN_PID_KEY = "MainPID";
const LOAD_STATE_KEY = "LoadState";
const ACTIVE_STATE_KEY = "ActiveState";

/** Failure of the systemd user scheduler that the user can fix; the message says exactly how. */
export class SystemdUnavailableError extends UserFacingError {}

/** What to do when `systemctl --user` does not answer. Shown before anything is written. */
export const SYSTEMD_UNAVAILABLE_MESSAGE = [
  "systemd user services are not available here, so cca cannot schedule this job. No unit was written and no setting was changed.",
  "On WSL2 (Ubuntu), turn systemd on once:",
  "  1. In Ubuntu, edit /etc/wsl.conf as root (sudo nano /etc/wsl.conf) so it contains these two lines, keeping any other section:",
  "       [boot]",
  "       systemd=true",
  "  2. In Windows PowerShell run: wsl --shutdown",
  "  3. Open Ubuntu again and check that this answers without an error: systemctl --user show-environment",
  "  4. Run this command again.",
  "On another Linux machine, log in through a normal session (the systemd user manager starts with it) or run: loginctl enable-linger $USER",
].join("\n");

export const systemdJobUnits = {
  [ScheduledJob.Auto]: {
    service: `${SYSTEMD_UNIT_NAMES.auto}.service`,
    timer: `${SYSTEMD_UNIT_NAMES.auto}.timer`,
  },
  [ScheduledJob.Guard]: {
    service: `${SYSTEMD_UNIT_NAMES.guard}.service`,
    timer: `${SYSTEMD_UNIT_NAMES.guard}.timer`,
    path: `${SYSTEMD_UNIT_NAMES.guard}.path`,
  },
  [ScheduledJob.Router]: { service: `${SYSTEMD_UNIT_NAMES.router}.service` },
} as const;

/** A value that reaches a unit file must stay on one line: a control character would add directives of its own. */
export function assertSafeUnitText(value: string): void {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < FIRST_CONTROL_CHARACTER || code === DELETE_CHARACTER) {
      throw new UserFacingError(
        "a path or value has a control character; cca will not write it into a unit file",
      );
    }
  }
}

function escapeQuoted(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
}

/** One argument of `ExecStart=`: quoted, with `%` and `$` made literal (systemd expands both). */
export function quoteExecArgument(value: string): string {
  assertSafeUnitText(value);
  return `"${escapeQuoted(value).replaceAll("$", "$$$$")}"`;
}

/** One `Environment=` assignment: the whole `NAME=value` quoted; `%` made literal. */
export function quoteEnvironment(name: string, value: string): string {
  assertSafeUnitText(name);
  assertSafeUnitText(value);
  return `"${escapeQuoted(`${name}=${value}`)}"`;
}

/** A path as the value of `StandardOutput=append:` (no quotes allowed there; only `%` needs care). */
function logTarget(file: string): string {
  assertSafeUnitText(file);
  return `append:${file.replaceAll("%", "%%")}`;
}

export interface ServiceUnitInput {
  readonly description: string;
  readonly execArgs: readonly string[];
  readonly logFile: string;
  readonly pathDirs: readonly string[];
  /** cca variables passed on to the job (only the ones that were set). */
  readonly extraEnv: Readonly<Record<string, string>>;
  /** `oneshot`: run by a timer or a path unit. `simple`: a long-running service that systemd restarts. */
  readonly kind: "oneshot" | "simple";
}

/** Text of a `.service` unit. Only paths and numbers: no secret. */
export function buildServiceUnit(input: ServiceUnitInput): string {
  assertSafeUnitText(input.description);
  const environment = { PATH: input.pathDirs.join(":"), ...input.extraEnv };
  const lines = [
    "[Unit]",
    `Description=${input.description}`,
    "",
    "[Service]",
    `Type=${input.kind}`,
    `ExecStart=${input.execArgs.map(quoteExecArgument).join(" ")}`,
    ...Object.entries(environment).map(([name, value]) => `Environment=${quoteEnvironment(name, value)}`),
    `StandardOutput=${logTarget(input.logFile)}`,
    `StandardError=${logTarget(input.logFile)}`,
  ];
  if (input.kind === "simple") {
    lines.push("Restart=always", "RestartSec=3", "", "[Install]", "WantedBy=default.target");
  } else {
    lines.push("TimeoutStartSec=1h");
  }
  return `${lines.join("\n")}\n`;
}

export interface TimerUnitInput {
  readonly description: string;
  readonly service: string;
  /** Seconds between the end of the timer's activation and the first run. */
  readonly firstRunSeconds: number;
  readonly intervalSeconds: number;
}

/** Text of a `.timer` unit: a first run shortly after it starts, then one every interval. */
export function buildTimerUnit(input: TimerUnitInput): string {
  assertSafeUnitText(input.description);
  return `${[
    "[Unit]",
    `Description=${input.description}`,
    "",
    "[Timer]",
    `OnActiveSec=${input.firstRunSeconds}s`,
    `OnUnitActiveSec=${input.intervalSeconds}s`,
    "AccuracySec=1s",
    `Unit=${input.service}`,
    "",
    "[Install]",
    "WantedBy=timers.target",
  ].join("\n")}\n`;
}

export interface PathUnitInput {
  readonly description: string;
  readonly service: string;
  readonly watchPaths: readonly string[];
}

/** Text of a `.path` unit: runs the service when one of the paths changes (the systemd counterpart of launchd `WatchPaths`). */
export function buildPathUnit(input: PathUnitInput): string {
  assertSafeUnitText(input.description);
  return `${[
    "[Unit]",
    `Description=${input.description}`,
    "",
    "[Path]",
    ...input.watchPaths.map((path) => {
      assertSafeUnitText(path);
      return `PathChanged=${path.replaceAll("%", "%%")}`;
    }),
    `Unit=${input.service}`,
    "",
    "[Install]",
    "WantedBy=default.target",
  ].join("\n")}\n`;
}

/** Writes a unit file: a temporary file in the same folder, then `rename` (a symbolic link at the target is replaced, not followed). */
export async function writeUnitFile(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `.${basename(file)}.cca-${process.pid}.tmp`);
  try {
    await writeFile(temporary, text, { mode: UNIT_FILE_MODE });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

export function systemctl(commands: CommandRunner, args: readonly string[]): Promise<string> {
  return commands.run("systemctl", ["--user", ...args]);
}

/** Throws `SystemdUnavailableError` (with the fix) when the systemd user manager does not answer. */
export async function assertSystemdUser(commands: CommandRunner): Promise<void> {
  try {
    await systemctl(commands, ["show-environment"]);
  } catch {
    throw new SystemdUnavailableError(SYSTEMD_UNAVAILABLE_MESSAGE);
  }
}

export async function systemdUserAvailable(commands: CommandRunner): Promise<boolean> {
  try {
    await assertSystemdUser(commands);
    return true;
  } catch {
    return false;
  }
}

/** A warning when the user's services stop at logout (lingering is off); null when it is on or cannot be read. */
export async function lingerWarning(commands: CommandRunner): Promise<string | null> {
  let user: string;
  try {
    user = userInfo().username;
    const answer = (
      await commands.run("loginctl", ["show-user", user, "--property=Linger", "--value"])
    ).trim();
    return answer === "no"
      ? `Note: lingering is off for ${user}, so user services stop when your last session ends (on WSL2, when the last terminal closes). To keep them running: loginctl enable-linger ${user}`
      : null;
  } catch {
    return null;
  }
}

export interface UnitSet {
  /** File name and text of each unit to write. */
  readonly files: readonly { readonly name: string; readonly text: string }[];
  /** Units to enable (they start at login). */
  readonly enable: readonly string[];
  /** Units to (re)start now, after enabling. */
  readonly start: readonly string[];
}

/** Writes the units, reloads systemd, enables them and (re)starts the ones that must run now. Checks systemd first. */
export async function installUnits(
  commands: CommandRunner,
  unitDir: string,
  units: UnitSet,
): Promise<{ readonly ok: boolean; readonly failure: string | null }> {
  await assertSystemdUser(commands);
  for (const file of units.files) {
    await writeUnitFile(join(unitDir, file.name), file.text);
  }
  try {
    await systemctl(commands, ["daemon-reload"]);
    await systemctl(commands, ["enable", ...units.enable]);
    for (const unit of units.start) {
      await systemctl(commands, ["restart", unit]);
    }
  } catch {
    return {
      ok: false,
      failure: `Wrote the units in ${unitDir}, but systemctl refused to start them. Try: systemctl --user daemon-reload && systemctl --user enable --now ${units.enable.join(" ")}`,
    };
  }
  return { ok: true, failure: null };
}

/** Disables the units, deletes their files and reloads systemd. Works without systemd too (then only the files go). */
export async function removeUnits(
  commands: CommandRunner,
  unitDir: string,
  names: readonly string[],
): Promise<{ readonly unloaded: boolean; readonly available: boolean; readonly removed: readonly string[] }> {
  const available = await systemdUserAvailable(commands);
  let unloaded = available;
  if (available) {
    for (const name of names) {
      try {
        await systemctl(commands, ["disable", "--now", name]);
      } catch {
        unloaded = false;
      }
    }
  }
  const removed: string[] = [];
  for (const name of names) {
    const file = join(unitDir, name);
    await rm(file, { force: true });
    removed.push(file);
  }
  if (available) {
    await systemctl(commands, ["daemon-reload"]).catch(() => "");
    // A unit whose last run failed would otherwise stay listed as failed after its file is gone.
    for (const name of names) await systemctl(commands, ["reset-failed", name]).catch(() => "");
  }
  return { unloaded, available, removed };
}

export interface SystemdProbe {
  /** The scheduler knows the job and it is armed (its timer is active, or the service itself for a long-running job). */
  readonly loaded: boolean;
  /** Pid of a live process of the job; null = none right now (normal between two timer runs). */
  readonly pid: number | null;
}

function properties(text: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of text.split("\n")) {
    const equals = line.indexOf("=");
    if (equals > 0) found.set(line.slice(0, equals), line.slice(equals + 1).trim());
  }
  return found;
}

/** Asks systemd about a job: only whether it is armed and whether a process is alive. */
export async function probeSystemdJob(commands: CommandRunner, job: ScheduledJob): Promise<SystemdProbe> {
  const units = systemdJobUnits[job];
  try {
    const service = properties(
      await systemctl(commands, ["show", units.service, `--property=${LOAD_STATE_KEY},${MAIN_PID_KEY}`]),
    );
    if (service.get(LOAD_STATE_KEY) !== "loaded") return { loaded: false, pid: null };
    const pid = Number(service.get(MAIN_PID_KEY) ?? "0");
    const timer = "timer" in units ? units.timer : null;
    if (timer !== null) {
      const state = properties(await systemctl(commands, ["show", timer, `--property=${ACTIVE_STATE_KEY}`]));
      if (state.get(ACTIVE_STATE_KEY) !== "active") return { loaded: false, pid: pid > 0 ? pid : null };
    }
    return { loaded: true, pid: pid > 0 ? pid : null };
  } catch {
    return { loaded: false, pid: null };
  }
}

/** Restarts a job without waiting for it to finish (a timer job runs a whole cycle). */
export async function restartSystemdJob(
  commands: CommandRunner,
  job: ScheduledJob,
  options: { readonly installed: boolean; readonly armed: boolean },
): Promise<{ readonly ok: boolean; readonly how: string }> {
  const units = systemdJobUnits[job];
  try {
    if (options.armed) {
      await systemctl(commands, ["--no-block", "restart", units.service]);
      return { ok: true, how: "restart" };
    }
    if (!options.installed) return { ok: false, how: "the job is not installed" };
    const armed = "timer" in units ? units.timer : units.service;
    await systemctl(commands, ["enable", "--now", armed]);
    await systemctl(commands, ["--no-block", "start", units.service]);
    return { ok: true, how: "enable" };
  } catch {
    return { ok: false, how: "systemctl refused" };
  }
}
