import { join } from "node:path";
import type { CcaPaths } from "./paths.js";
import { jobName, Platform, type PlatformName, ScheduledJob } from "./platform.js";

/**
 * The file whose presence means "this job is installed": the launchd `.plist` on macOS, the unit that arms it on
 * Linux (the timer of the auto and guard jobs, the service of the router).
 */
export function installedMarkerFile(paths: CcaPaths, platform: PlatformName, job: ScheduledJob): string {
  if (platform === Platform.Linux) return join(paths.systemdUserDir, jobName(platform, job));
  switch (job) {
    case ScheduledJob.Auto:
      return paths.launchAgentFile;
    case ScheduledJob.Guard:
      return paths.guardLaunchAgentFile;
    case ScheduledJob.Router:
      return paths.routerLaunchAgentFile;
  }
}
