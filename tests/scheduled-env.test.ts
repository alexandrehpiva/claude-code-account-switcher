import { describe, expect, it } from "vitest";
import { scheduledEnv } from "../src/cli/scheduled-env.js";

describe("variables forwarded to scheduled jobs", () => {
  it("given no cca variable set, when collected, then nothing is forwarded", () => {
    // Given
    const env = { PATH: "/usr/bin", HOME: "/tmp/somebody" };
    // When
    const forwarded = scheduledEnv(env);
    // Then
    expect(forwarded).toEqual({});
  });

  it("given the burn expiring and desktop channel overrides, when collected, then launchd and systemd receive them", () => {
    // Given
    const env = { CCA_HOME: "/tmp/state", CCA_AUTO_BURN_EXPIRING: "0", CCA_NOTIFY_OS: "off" };
    // When
    const forwarded = scheduledEnv(env);
    // Then
    expect(forwarded).toEqual(env);
  });
});
