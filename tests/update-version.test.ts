import { describe, expect, it } from "vitest";
import { isAcceptableRepository } from "../src/update/update-config.js";
import { compareVersions, formatVersion, latestReleaseTag, parseVersion } from "../src/update/version.js";

describe("release versions", () => {
  it("given tags with and without the v, when parsed, then both give the same version", () => {
    // When / Then
    expect(parseVersion("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(parseVersion("1.2.3")).toEqual({ major: 1, minor: 2, patch: 3 });
    expect(formatVersion({ major: 0, minor: 4, patch: 0 })).toBe("0.4.0");
  });

  it("given things that are not a release, when parsed, then they are refused", () => {
    // When / Then
    for (const text of [
      "",
      "v1",
      "1.2",
      "1.2.3.4",
      "v1.2.3-rc.1",
      "v1.2.x",
      "main",
      "v-1.2.3",
      "1.2.3+build",
    ]) {
      expect(parseVersion(text), text).toBeNull();
    }
  });

  it("given 0.10.0 and 0.9.0, when compared, then 0.10.0 is newer (numbers, not text)", () => {
    // When / Then
    const older = parseVersion("0.9.0");
    const newer = parseVersion("0.10.0");
    if (older === null || newer === null) throw new Error("fixture");
    expect(compareVersions(newer, older)).toBeGreaterThan(0);
    expect(compareVersions(older, newer)).toBeLessThan(0);
    expect(compareVersions(older, older)).toBe(0);
  });

  it("given a mix of tags, when the latest is picked, then pre-releases and other tags are ignored", () => {
    // When
    const latest = latestReleaseTag(["v0.1.0", "v0.10.0", "v0.9.5", "v1.0.0-rc.1", "nightly", "backup-2026"]);

    // Then
    expect(latest?.tag).toBe("v0.10.0");
    expect(latestReleaseTag(["nightly"])).toBeNull();
    expect(latestReleaseTag([])).toBeNull();
  });
});

describe("repository addresses", () => {
  it("given the usual forms, when checked, then they are accepted", () => {
    // When / Then
    for (const text of [
      "https://github.com/someone/claude-code-account-switcher.git",
      "ssh://git@example.com/x/y.git",
      "git@github.com:someone/fork.git",
      "file:///srv/repo.git",
      "/srv/repo.git",
    ]) {
      expect(isAcceptableRepository(text), text).toBe(true);
    }
  });

  it("given an option, a command transport, a plain http address or a blank, when checked, then they are refused", () => {
    // When / Then
    for (const text of [
      "",
      "--upload-pack=touch /tmp/x",
      "ext::sh -c touch /tmp/x",
      "http://example.com/x.git",
      "https://example.com/a b.git",
      "https://example.com/x.git\nsecond",
      "relative/path",
    ]) {
      expect(isAcceptableRepository(text), text).toBe(false);
    }
  });
});
