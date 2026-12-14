/** A release version: `MAJOR.MINOR.PATCH`, numbers only. */
export interface Version {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

const PART_COUNT = 3;
const DIGITS_ONLY = /^\d+$/;

/**
 * Reads `1.2.3` or `v1.2.3`. Anything else (a pre-release, a build suffix, a branch name) is not a release and gives
 * null. This parses a structured version string, not free text.
 */
export function parseVersion(text: string): Version | null {
  const body = text.startsWith("v") ? text.slice(1) : text;
  const parts = body.split(".");
  if (parts.length !== PART_COUNT || !parts.every((part) => DIGITS_ONLY.test(part))) return null;
  const [major, minor, patch] = parts.map(Number);
  if (major === undefined || minor === undefined || patch === undefined) return null;
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  return { major, minor, patch };
}

export function formatVersion(version: Version): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

/** Negative when `a` is older than `b`, zero when equal, positive when newer. */
export function compareVersions(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

export interface ReleaseTag {
  readonly tag: string;
  readonly version: Version;
}

/** The highest release tag among `tags`; tags that are not `vMAJOR.MINOR.PATCH` are ignored. */
export function latestReleaseTag(tags: readonly string[]): ReleaseTag | null {
  let best: ReleaseTag | null = null;
  for (const tag of tags) {
    if (!tag.startsWith("v")) continue;
    const version = parseVersion(tag);
    if (version !== null && (best === null || compareVersions(version, best.version) > 0)) {
      best = { tag, version };
    }
  }
  return best;
}
