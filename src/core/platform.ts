/** Operating systems `cca` runs on. WSL2 reports `linux`, so it takes the Linux paths. */
export const Platform = { Macos: "macos", Linux: "linux" } as const;
export type PlatformName = (typeof Platform)[keyof typeof Platform];

/** Maps Node's `process.platform` to a supported platform: `darwin` is macOS, everything else is treated as Linux. */
export function platformOf(nodePlatform: string = process.platform): PlatformName {
  return nodePlatform === "darwin" ? Platform.Macos : Platform.Linux;
}

/** The background jobs `cca` installs. */
export const ScheduledJob = { Auto: "auto", Guard: "guard", Router: "router" } as const;
export type ScheduledJob = (typeof ScheduledJob)[keyof typeof ScheduledJob];

/** launchd labels (macOS). */
export const LAUNCHD_LABELS: Readonly<Record<ScheduledJob, string>> = {
  [ScheduledJob.Auto]: "com.claude-accounts.auto",
  [ScheduledJob.Guard]: "com.claude-accounts.guard",
  [ScheduledJob.Router]: "com.claude-accounts.router",
};

/** systemd user unit base names (Linux): `<name>.service`, plus `.timer` for auto and guard, `.path` for guard. */
export const SYSTEMD_UNIT_NAMES: Readonly<Record<ScheduledJob, string>> = {
  [ScheduledJob.Auto]: "cca-auto",
  [ScheduledJob.Guard]: "cca-guard",
  [ScheduledJob.Router]: "cca-router",
};

/** The scheduler of a platform, as the user knows it. */
export function schedulerName(platform: PlatformName): string {
  return platform === Platform.Linux ? "systemd user unit" : "launchd agent";
}

/** How the scheduler names a job: the launchd label, or the systemd unit that arms it. */
export function jobName(platform: PlatformName, job: ScheduledJob): string {
  if (platform === Platform.Macos) return LAUNCHD_LABELS[job];
  return job === ScheduledJob.Router
    ? `${SYSTEMD_UNIT_NAMES[job]}.service`
    : `${SYSTEMD_UNIT_NAMES[job]}.timer`;
}

/** The command that restarts a job, for messages. */
export function restartHint(platform: PlatformName, job: ScheduledJob): string {
  return platform === Platform.Linux
    ? `systemctl --user restart ${SYSTEMD_UNIT_NAMES[job]}.service`
    : `launchctl kickstart -k gui/$(id -u)/${LAUNCHD_LABELS[job]}`;
}

/** The command that shows what the scheduler knows about a job, for messages. */
export function inspectHint(platform: PlatformName, job: ScheduledJob): string {
  const unit = SYSTEMD_UNIT_NAMES[job];
  if (platform === Platform.Linux) {
    return job === ScheduledJob.Router
      ? `systemctl --user status ${unit}.service`
      : `systemctl --user status ${unit}.timer ${unit}.service`;
  }
  return `launchctl print gui/$(id -u)/${LAUNCHD_LABELS[job]}`;
}

/** What `cca` calls the platform's login store, for messages. */
export function credentialStoreName(platform: PlatformName): string {
  return platform === Platform.Linux ? "credentials file" : "Keychain";
}
