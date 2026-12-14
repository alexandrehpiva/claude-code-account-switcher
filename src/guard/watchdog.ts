// Watchdog of the scheduled monitor, from outside it. The auto job (`com.claude-accounts.auto`) stamps a heartbeat on
// every tick; if the job dies, hangs or stops measuring, nothing inside it can say so. The guard job (every 5 min)
// reads that heartbeat, restarts the job, and tells the assistant ONCE per incident. The auto job, in turn, reads the
// guard's heartbeat (see `checkGuardHeartbeat`), so neither watcher is unwatched.
import type { AutoConfig } from "../auto/auto-config.js";
import { type AutoState, AutoStateStore } from "../auto/auto-state.js";
import type { CommandRunner } from "../auto/command-runner.js";
import { gapLimitSeconds } from "../auto/heartbeat.js";
import { LAUNCH_AGENT_LABEL } from "../auto/schedule.js";
import { probeSystemdJob, restartSystemdJob } from "../auto/systemd.js";
import type { CcaPaths } from "../core/paths.js";
import {
  inspectHint,
  jobName,
  Platform,
  type PlatformName,
  restartHint,
  ScheduledJob,
} from "../core/platform.js";
import type { ClockPort } from "../core/types.js";
import { appendGuardEvent } from "../integration/events.js";
import { raiseAlarm } from "../notify/alarm.js";
import { alarmRouteOf } from "../notify/alarm-route.js";
import type { ExecutableResolver } from "../notify/notifier.js";
import type { OsChannelDeps } from "../notify/os-channel.js";
import { GUARD_INTERVAL_SECONDS, GUARD_LAUNCH_AGENT_LABEL, GuardEventType } from "./constants.js";
import {
  type GuardState,
  GuardStateStore,
  WatchAlertStage,
  type WatchdogState,
  WatchVerdict,
} from "./guard-state.js";

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_HOUR = 3600;
/** Restarts tried for one incident; after them the owner is told it persists and the watchdog stops restarting. */
export const MAX_RESTARTS = 3;
/** The guard is silent beyond this many of its own intervals (it runs every 5 min). */
const GUARD_STALE_INTERVALS = 6;
/** Silence (s) beyond which the guard counts as stopped. */
export const GUARD_STALE_SECONDS = GUARD_STALE_INTERVALS * GUARD_INTERVAL_SECONDS;
/** After a restart, how long to wait for the first tick and how often to look. */
const BACK_WAIT_MS = 20_000;
const BACK_POLL_MS = 2000;

export interface JobProbe {
  /** launchd (or, on Linux, the systemd timer or service) knows the job and it is armed. */
  readonly loaded: boolean;
  /** Pid of a live process of the job; null = none right now (normal between two interval runs). */
  readonly pid: number | null;
}

/** Parses `launchctl print gui/<uid>/<label>`: only whether a process is alive. */
export function parseLaunchctlPrint(text: string): JobProbe {
  const match = /^\s*pid = (\d+)\s*$/mu.exec(text);
  return { loaded: true, pid: match === null ? null : Number(match[1]) };
}

/** `systemd` set = ask systemd about that job (Linux) instead of launchd. */
export async function probeJob(
  commands: CommandRunner,
  uid: number,
  label: string,
  systemd?: ScheduledJob,
): Promise<JobProbe> {
  if (systemd !== undefined) return probeSystemdJob(commands, systemd);
  try {
    return parseLaunchctlPrint(await commands.run("launchctl", ["print", `gui/${uid}/${label}`]));
  } catch {
    return { loaded: false, pid: null };
  }
}

export interface RestartResult {
  readonly ok: boolean;
  /** Short fixed text (never the command output). */
  readonly how: string;
}

/** Restarts a launchd job: `kickstart -k` when loaded, `bootstrap` + `kickstart` when only the plist exists. */
export async function restartJob(
  commands: CommandRunner,
  options: {
    uid: number;
    label: string;
    plistFile: string;
    plistExists: boolean;
    probe: JobProbe;
    /** Set on Linux: restarts that job through systemd (`plistExists` then means the units are installed). */
    systemd?: ScheduledJob;
  },
): Promise<RestartResult> {
  if (options.systemd !== undefined) {
    return restartSystemdJob(commands, options.systemd, {
      installed: options.plistExists,
      armed: options.probe.loaded,
    });
  }
  const domain = `gui/${options.uid}`;
  const target = `${domain}/${options.label}`;
  try {
    if (options.probe.loaded) {
      await commands.run("launchctl", ["kickstart", "-k", target]);
      return { ok: true, how: "kickstart" };
    }
    if (!options.plistExists) return { ok: false, how: "the job is not installed" };
    await commands.run("launchctl", ["bootstrap", domain, options.plistFile]);
    await commands.run("launchctl", ["kickstart", target]);
    return { ok: true, how: "bootstrap" };
  } catch {
    return { ok: false, how: "launchctl refused" };
  }
}

function latest(...stamps: readonly (string | null | undefined)[]): string | null {
  const times = stamps.filter((stamp): stamp is string => typeof stamp === "string");
  if (times.length === 0) return null;
  return times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b));
}

function secondsBetween(from: string, now: Date): number {
  return Math.max(0, Math.round((now.getTime() - Date.parse(from)) / MS_PER_SECOND));
}

/** Silence (s) of the auto job beyond which it is stopped: the same limit the gap alarm uses. */
export function autoLimitSeconds(config: Pick<AutoConfig, "checkMaxSeconds">): number {
  return gapLimitSeconds(config);
}

export interface AutoAssessment {
  readonly verdict: WatchVerdict;
  /** Seconds since the last sign of life (tick or measurement); null = none recorded. */
  readonly silentSeconds: number | null;
  /** Seconds the measurement due at `nextCheckAt` is late; null = not late. */
  readonly overdueSeconds: number | null;
  readonly limitSeconds: number;
  /** The stamp that identifies the incident. */
  readonly evidenceAt: string | null;
}

/**
 * Judges the auto job from its own state file and, when known, whether launchd has a live process for it.
 * The heartbeat is the newer of the last tick and the last real measurement (a long measurement burst measures
 * without ticking). Silent past the limit: `hung` with a live process, otherwise `stopped`. Ticking but the due
 * measurement is more than the limit late: `not-measuring`.
 */
export function assessAuto(input: {
  readonly state: Pick<AutoState, "lastTickAt" | "lastMeasuredAt" | "nextCheckAt">;
  readonly limitSeconds: number;
  readonly now: Date;
  /** null = unknown (the MCP tool reads files only): a silent job is then reported as `stopped`. */
  readonly probe: JobProbe | null;
}): AutoAssessment {
  const { state, limitSeconds, now, probe } = input;
  const heartbeat = latest(state.lastTickAt, state.lastMeasuredAt);
  const base = { limitSeconds, overdueSeconds: null, evidenceAt: heartbeat };
  if (heartbeat === null) {
    const dead = probe !== null && !probe.loaded;
    return { ...base, verdict: dead ? WatchVerdict.Stopped : WatchVerdict.Healthy, silentSeconds: null };
  }
  const silentSeconds = secondsBetween(heartbeat, now);
  if (silentSeconds > limitSeconds) {
    const hung = probe !== null && probe.pid !== null;
    return { ...base, verdict: hung ? WatchVerdict.Hung : WatchVerdict.Stopped, silentSeconds };
  }
  if (state.nextCheckAt !== null && Date.parse(state.nextCheckAt) <= now.getTime()) {
    const measuredSince = state.lastMeasuredAt !== null && state.lastMeasuredAt >= state.nextCheckAt;
    const late = secondsBetween(state.nextCheckAt, now);
    if (!measuredSince && late > limitSeconds) {
      return {
        verdict: WatchVerdict.NotMeasuring,
        silentSeconds,
        overdueSeconds: late,
        limitSeconds,
        evidenceAt: state.nextCheckAt,
      };
    }
  }
  return { ...base, verdict: WatchVerdict.Healthy, silentSeconds };
}

/** Short duration in Portuguese for the messages: "40 s", "14 min", "2 h 05 min". */
export function describeSilence(seconds: number): string {
  if (seconds < SECONDS_PER_MINUTE) return `${seconds} s`;
  if (seconds < SECONDS_PER_HOUR) return `${Math.round(seconds / SECONDS_PER_MINUTE)} min`;
  const hours = Math.floor(seconds / SECONDS_PER_HOUR);
  const minutes = Math.round((seconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE);
  return `${hours} h ${String(minutes).padStart(2, "0")} min`;
}

export interface WatchdogOutcome {
  readonly restart: RestartResult | null;
  /** The job ticked again within the wait after the restart. */
  readonly back: boolean | null;
}

export function detectedText(
  assessment: AutoAssessment,
  outcome: WatchdogOutcome,
  platform: PlatformName = Platform.Macos,
): string {
  const what =
    assessment.verdict === WatchVerdict.Hung
      ? `travou (o processo está vivo, mas há ${describeSilence(assessment.silentSeconds ?? 0)} sem medir nem bater)`
      : assessment.verdict === WatchVerdict.NotMeasuring
        ? `está rodando, mas não mede: a medição devia ter saído há ${describeSilence(assessment.overdueSeconds ?? 0)}`
        : assessment.silentSeconds === null
          ? "nunca bateu desde que foi instalado"
          : `parou (sem sinal de vida há ${describeSilence(assessment.silentSeconds)})`;
  const tail =
    outcome.restart === null
      ? "Não reiniciei agora (já tentei antes para este problema)."
      : !outcome.restart.ok
        ? `Tentei reiniciar e não consegui (${outcome.restart.how}). Reinicie com: ${restartHint(platform, ScheduledJob.Auto)}`
        : outcome.back === true
          ? "Reiniciei o job e ele já voltou a bater."
          : "Reiniciei o job, mas ainda não voltou a bater; olho de novo em 5 min.";
  return `Alerta cca: o vigia das contas (${jobName(platform, ScheduledJob.Auto)}) ${what}. Nesse tempo nada foi medido nem trocado. ${tail}`;
}

export function persistingText(assessment: AutoAssessment, platform: PlatformName = Platform.Macos): string {
  const since =
    assessment.silentSeconds === null ? "" : ` (${describeSilence(assessment.silentSeconds)} de silêncio)`;
  return `Alerta cca: o vigia das contas (${jobName(platform, ScheduledJob.Auto)}) continua com problema${since} depois de ${MAX_RESTARTS} reinícios. Parei de reiniciar; preciso de olho humano: cca auto status e ${inspectHint(platform, ScheduledJob.Auto)}.`;
}

export interface WatchdogDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly commands: CommandRunner;
  readonly resolveExecutable: ExecutableResolver;
  readonly config: AutoConfig;
  /** The desktop notification channel; absent = none. */
  readonly os?: OsChannelDeps;
  readonly uid: number;
  /** Default: macOS. On Linux the jobs are systemd user units. */
  readonly platform?: PlatformName;
  /** The auto job's plist exists (it is installed). */
  readonly plistExists: boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly log: (line: string) => void;
  /** Overrides the silence limit (s); tests and manual checks. */
  readonly limitSeconds?: number;
}

export interface WatchdogReport {
  readonly verdict: WatchVerdict;
  readonly assessment: AutoAssessment | null;
  /** The last watchdog run was itself too long ago (a sleeping Mac): the silence is shared, so nothing is judged. */
  readonly skipped: boolean;
  readonly restart: RestartResult | null;
  readonly back: boolean | null;
  readonly alert: WatchAlertStage | null;
  readonly alertChannel: string | null;
}

async function waitForTick(
  deps: WatchdogDeps,
  store: AutoStateStore,
  since: string | null,
): Promise<boolean> {
  const deadline = deps.clock.now().getTime() + BACK_WAIT_MS;
  for (;;) {
    const { lastTickAt } = await store.load();
    if (lastTickAt !== null && (since === null || Date.parse(lastTickAt) > Date.parse(since))) return true;
    if (deps.clock.now().getTime() >= deadline) return false;
    await deps.sleep(BACK_POLL_MS);
  }
}

function incidentKeyOf(assessment: AutoAssessment): string {
  return `${assessment.verdict}|${assessment.evidenceAt ?? "-"}`;
}

/**
 * One pass of the watchdog: judge the auto job, restart it (up to `MAX_RESTARTS` per incident) and tell the
 * assistant once when found and once more if the restarts did not cure it. Never throws for a failed
 * restart or notification: it records and moves on.
 */
export async function runWatchdog(deps: WatchdogDeps): Promise<WatchdogReport> {
  const now = deps.clock.now();
  const guardStore = new GuardStateStore(deps.paths.guardStateFile);
  const autoStore = new AutoStateStore(deps.paths.autoStateFile);
  const limitSeconds = deps.limitSeconds ?? autoLimitSeconds(deps.config);
  const guardState = await guardStore.load();
  const previous = guardState.watchdog ?? null;
  const save = async (next: WatchdogState): Promise<void> => {
    const fresh = await guardStore.load();
    await guardStore.save({ ...fresh, watchdog: next });
  };

  // The watchdog was itself silent for longer than the limit: the Mac slept or the guard was down, so the auto
  // job's silence is the same silence. Judge on the next run, when both have had time to tick.
  if (previous !== null && secondsBetween(previous.at, now) > limitSeconds) {
    await save({ ...previous, at: now.toISOString() });
    deps.log("watchdog: the previous run was too long ago (sleep?); judging on the next one.");
    return {
      verdict: previous.verdict,
      assessment: null,
      skipped: true,
      restart: null,
      back: null,
      alert: null,
      alertChannel: null,
    };
  }

  const platform = deps.platform ?? Platform.Macos;
  const systemd = platform === Platform.Linux ? ScheduledJob.Auto : undefined;
  const probe = await probeJob(deps.commands, deps.uid, LAUNCH_AGENT_LABEL, systemd);
  const state = await autoStore.load();
  const assessment = assessAuto({ state, limitSeconds, now, probe });

  if (assessment.verdict === WatchVerdict.Healthy) {
    if (previous?.incidentKey != null) {
      await record(deps, "recovered", previous.verdict, "the auto job is ticking and measuring again");
      deps.log("watchdog: the auto job is back to normal.");
    }
    await save({
      at: now.toISOString(),
      verdict: WatchVerdict.Healthy,
      incidentKey: null,
      restarts: 0,
      alerted: [],
    });
    return {
      verdict: WatchVerdict.Healthy,
      assessment,
      skipped: false,
      restart: null,
      back: null,
      alert: null,
      alertChannel: null,
    };
  }

  const key = incidentKeyOf(assessment);
  const sameIncident = previous?.incidentKey === key;
  let restarts = sameIncident ? previous.restarts : 0;
  const alerted = new Set(sameIncident ? previous.alerted : []);
  let outcome: WatchdogOutcome = { restart: null, back: null };

  if (restarts < MAX_RESTARTS) {
    const restart = await restartJob(deps.commands, {
      uid: deps.uid,
      label: LAUNCH_AGENT_LABEL,
      plistFile: deps.paths.launchAgentFile,
      plistExists: deps.plistExists,
      probe,
      ...(systemd === undefined ? {} : { systemd }),
    });
    restarts += 1;
    // Only a silent job proves itself by ticking again; a ticking one that does not measure is judged on the next run.
    const silent = assessment.verdict === WatchVerdict.Stopped || assessment.verdict === WatchVerdict.Hung;
    const back = restart.ok && silent ? await waitForTick(deps, autoStore, state.lastTickAt) : null;
    outcome = { restart, back };
    deps.log(
      `watchdog: auto job ${assessment.verdict}; restart ${restarts}/${MAX_RESTARTS}: ${restart.ok ? restart.how : `failed (${restart.how})`}${back === true ? ", ticking again" : ""}.`,
    );
  }

  let stage: WatchAlertStage | null = null;
  let text: string | null = null;
  if (!alerted.has(WatchAlertStage.Detected)) {
    stage = WatchAlertStage.Detected;
    text = detectedText(assessment, outcome, platform);
  } else if (outcome.restart === null && !alerted.has(WatchAlertStage.Persisting)) {
    stage = WatchAlertStage.Persisting;
    text = persistingText(assessment, platform);
  }
  let alertChannel: string | null = null;
  if (stage !== null && text !== null) {
    alertChannel = await raiseAlarm({
      runner: deps.commands,
      resolveExecutable: deps.resolveExecutable,
      sessionId: deps.config.alarmSessionId,
      route: alarmRouteOf(deps.config.notify, deps.os),
      text,
    });
    // An alert that could not go out is retried on the next run; only a sent one counts as told.
    if (alertChannel !== null) alerted.add(stage);
  }
  await record(
    deps,
    stage === null ? "restart" : stage,
    assessment.verdict,
    text ?? `restart ${restarts}/${MAX_RESTARTS} (${outcome.restart?.ok === true ? "ok" : "failed"})`,
  );
  await save({
    at: now.toISOString(),
    verdict: assessment.verdict,
    incidentKey: key,
    restarts,
    alerted: [...alerted],
  });
  return {
    verdict: assessment.verdict,
    assessment,
    skipped: false,
    restart: outcome.restart,
    back: outcome.back,
    alert: stage,
    alertChannel,
  };
}

async function record(
  deps: Pick<WatchdogDeps, "paths" | "clock">,
  action: string,
  verdict: string,
  message: string,
): Promise<void> {
  await appendGuardEvent(deps.paths.eventsFile, {
    version: 1,
    at: deps.clock.now().toISOString(),
    type: GuardEventType.Watchdog,
    action,
    reason: verdict,
    message,
  });
}

/** Last sign of life of the guard: its watchdog run or its last check, whichever is newer. */
export function guardHeartbeat(state: Pick<GuardState, "lastCheck" | "watchdog">): string | null {
  return latest(state.lastCheck?.at, state.watchdog?.at);
}

export interface GuardHealth {
  readonly lastRunAt: string | null;
  readonly silentSeconds: number | null;
  readonly limitSeconds: number;
  readonly stale: boolean;
}

export function assessGuard(state: Pick<GuardState, "lastCheck" | "watchdog">, now: Date): GuardHealth {
  const lastRunAt = guardHeartbeat(state);
  const silentSeconds = lastRunAt === null ? null : secondsBetween(lastRunAt, now);
  return {
    lastRunAt,
    silentSeconds,
    limitSeconds: GUARD_STALE_SECONDS,
    stale: silentSeconds !== null && silentSeconds > GUARD_STALE_SECONDS,
  };
}

/** Health block of `cca_status`: both jobs judged from their files only (no launchctl). */
export async function readHealth(
  paths: CcaPaths,
  config: Pick<AutoConfig, "checkMaxSeconds">,
  now: Date,
): Promise<{ auto: AutoAssessment & { lastTickAt: string | null }; guard: GuardHealth }> {
  const auto = await new AutoStateStore(paths.autoStateFile).load();
  const guard = await new GuardStateStore(paths.guardStateFile).load();
  return {
    auto: {
      ...assessAuto({ state: auto, limitSeconds: autoLimitSeconds(config), now, probe: null }),
      lastTickAt: auto.lastTickAt,
    },
    guard: assessGuard(guard, now),
  };
}

export interface GuardHeartbeatDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly commands: CommandRunner;
  readonly resolveExecutable: ExecutableResolver;
  readonly config: AutoConfig;
  /** The desktop notification channel; absent = none. */
  readonly os?: OsChannelDeps;
  readonly uid: number;
  readonly platform?: PlatformName;
  readonly guardPlistExists: boolean;
  readonly log: (line: string) => void;
}

/**
 * The auto job watches the guard: when the guard's heartbeat is stale it is suspected; if it is still stale
 * `GUARD_INTERVAL_SECONDS` later (a Mac that just woke gets the time to run it) the guard job is restarted and the
 * assistant told once. A guard that comes back clears the suspicion.
 */
export async function checkGuardHeartbeat(deps: GuardHeartbeatDeps): Promise<"ok" | "suspected" | "alerted"> {
  const now = deps.clock.now();
  const autoStore = new AutoStateStore(deps.paths.autoStateFile);
  const guard = assessGuard(await new GuardStateStore(deps.paths.guardStateFile).load(), now);
  const current = (await autoStore.load()).guardAlert;
  if (!guard.stale || guard.lastRunAt === null || !deps.guardPlistExists) {
    if (current !== null) await autoStore.update({ guardAlert: null });
    return "ok";
  }
  const suspect =
    current !== null && current.heartbeatAt === guard.lastRunAt
      ? current
      : { heartbeatAt: guard.lastRunAt, suspectSince: now.toISOString(), alerted: false };
  if (secondsBetween(suspect.suspectSince, now) < GUARD_INTERVAL_SECONDS) {
    await autoStore.update({ guardAlert: suspect });
    return "suspected";
  }
  if (suspect.alerted) return "alerted";
  const guardSystemd = deps.platform === Platform.Linux ? ScheduledJob.Guard : undefined;
  const probe = await probeJob(deps.commands, deps.uid, GUARD_LAUNCH_AGENT_LABEL, guardSystemd);
  const restart = await restartJob(deps.commands, {
    uid: deps.uid,
    label: GUARD_LAUNCH_AGENT_LABEL,
    plistFile: deps.paths.guardLaunchAgentFile,
    plistExists: true,
    probe,
    ...(guardSystemd === undefined ? {} : { systemd: guardSystemd }),
  });
  const outcome = restart.ok
    ? "Reiniciei o job do guard."
    : `Tentei reiniciar o job do guard e não consegui (${restart.how}).`;
  const channel = await raiseAlarm({
    runner: deps.commands,
    resolveExecutable: deps.resolveExecutable,
    sessionId: deps.config.alarmSessionId,
    route: alarmRouteOf(deps.config.notify, deps.os),
    text: `Alerta cca: o guard (${jobName(deps.platform ?? Platform.Macos, ScheduledJob.Guard)}), que vigia o monitor das contas, está sem rodar há ${describeSilence(guard.silentSeconds ?? 0)}. ${outcome} O monitor continua medindo; só perdeu o vigia dele.`,
  });
  deps.log(`watchdog: the guard has been silent for ${guard.silentSeconds} s; ${outcome}`);
  // An alert that did not go out is retried on a later tick.
  await autoStore.update({ guardAlert: { ...suspect, alerted: channel !== null } });
  return "alerted";
}
