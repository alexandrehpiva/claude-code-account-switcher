import { describe, expect, it } from "vitest";
import {
  credentialStoreName,
  inspectHint,
  jobName,
  LAUNCHD_LABELS,
  Platform,
  platformOf,
  restartHint,
  ScheduledJob,
  schedulerName,
} from "../src/core/platform.js";

describe("platform", () => {
  it("given Node's platform names, when mapping them, then darwin is macOS and everything else is Linux", () => {
    // When / Then
    expect(platformOf("darwin")).toBe(Platform.Macos);
    expect(platformOf("linux")).toBe(Platform.Linux);
    expect(platformOf("freebsd")).toBe(Platform.Linux);
  });

  it("given each job, when naming it per platform, then macOS keeps the launchd labels and Linux names the systemd unit", () => {
    // When / Then
    expect(jobName(Platform.Macos, ScheduledJob.Auto)).toBe("com.claude-accounts.auto");
    expect(jobName(Platform.Macos, ScheduledJob.Guard)).toBe(LAUNCHD_LABELS.guard);
    expect(jobName(Platform.Linux, ScheduledJob.Auto)).toBe("cca-auto.timer");
    expect(jobName(Platform.Linux, ScheduledJob.Guard)).toBe("cca-guard.timer");
    expect(jobName(Platform.Linux, ScheduledJob.Router)).toBe("cca-router.service");
  });

  it("given the hints, when asking per platform, then macOS keeps the launchctl commands and Linux gets systemctl", () => {
    // When / Then
    expect(restartHint(Platform.Macos, ScheduledJob.Auto)).toBe(
      "launchctl kickstart -k gui/$(id -u)/com.claude-accounts.auto",
    );
    expect(inspectHint(Platform.Macos, ScheduledJob.Auto)).toBe(
      "launchctl print gui/$(id -u)/com.claude-accounts.auto",
    );
    expect(restartHint(Platform.Linux, ScheduledJob.Guard)).toBe(
      "systemctl --user restart cca-guard.service",
    );
    expect(inspectHint(Platform.Linux, ScheduledJob.Router)).toBe(
      "systemctl --user status cca-router.service",
    );
    expect(inspectHint(Platform.Linux, ScheduledJob.Auto)).toBe(
      "systemctl --user status cca-auto.timer cca-auto.service",
    );
  });

  it("given a platform, when naming its scheduler and login store, then the words are the right ones", () => {
    // When / Then
    expect(schedulerName(Platform.Macos)).toBe("launchd agent");
    expect(schedulerName(Platform.Linux)).toBe("systemd user unit");
    expect(credentialStoreName(Platform.Macos)).toBe("Keychain");
    expect(credentialStoreName(Platform.Linux)).toBe("credentials file");
  });
});
