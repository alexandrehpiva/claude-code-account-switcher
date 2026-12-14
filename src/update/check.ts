import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ClockPort } from "../core/types.js";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import type { ExecPort } from "./exec-port.js";
import { DEFAULT_REPOSITORY, isAcceptableRepository, type UpdateConfig } from "./update-config.js";
import { compareVersions, formatVersion, latestReleaseTag, parseVersion } from "./version.js";

const MS_PER_HOUR = 3_600_000;
const MS_PER_MINUTE = 60_000;
const GIT_TIMEOUT_MS = 15_000;
/** After a failed attempt (offline, unreachable) the network is left alone for this long. */
export const RETRY_AFTER_FAILURE_MINUTES = 30;

export const UpdateStatus = {
  UpToDate: "up-to-date",
  UpdateAvailable: "update-available",
  /** Nothing is known: offline with no earlier answer, or the repository has no release tag. */
  Unknown: "unknown",
  Disabled: "disabled",
} as const;
export type UpdateStatus = (typeof UpdateStatus)[keyof typeof UpdateStatus];

export const CheckSource = {
  Network: "network",
  Cache: "cache",
  /** The network failed or is being left alone; the last known answer is used. */
  StaleCache: "stale-cache",
  None: "none",
} as const;
export type CheckSource = (typeof CheckSource)[keyof typeof CheckSource];

export interface UpdateCheck {
  readonly status: UpdateStatus;
  readonly installed: string;
  /** Highest release version in the repository; null = not known. */
  readonly latest: string | null;
  readonly latestTag: string | null;
  readonly repository: string;
  readonly source: CheckSource;
  /** When the repository was last reached; null = never. */
  readonly checkedAt: string | null;
  /** Earliest time the next check goes to the network; null = right away. */
  readonly nextCheckAt: string | null;
  readonly reason: string | null;
}

const cacheSchema = z.object({
  version: z.literal(1),
  repository: z.string(),
  checkedAt: z.string().nullable().default(null),
  latestTag: z.string().nullable().default(null),
  lastFailedAt: z.string().nullable().default(null),
});
type UpdateCache = z.infer<typeof cacheSchema>;

export function updateCacheFile(home: string): string {
  return join(home, "update-check.json");
}

/** Version of the installed package (`dist/update` and `src/update` both sit two folders below `package.json`). */
export function installedVersion(root: string): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const version = (raw as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The folder of the installed package (the one that holds `package.json`, `dist` and `skills`). */
export function installRoot(moduleUrl: string): string {
  return fileURLToPath(new URL("../../", moduleUrl));
}

/**
 * Where to look for releases: the configured repository, else the `origin` of the checkout `cca` runs from (so a fork
 * points at itself without any setting), else the public repository.
 */
export async function resolveRepository(config: UpdateConfig, exec: ExecPort, root: string): Promise<string> {
  if (config.repository !== null) return config.repository;
  try {
    const origin = (
      await exec.run("git", ["-C", root, "remote", "get-url", "origin"], { timeoutMs: GIT_TIMEOUT_MS })
    ).trim();
    if (isAcceptableRepository(origin)) return origin;
  } catch {
    // Not a git checkout, or no origin: the public repository.
  }
  return DEFAULT_REPOSITORY;
}

/** Release tags of a remote repository (`git ls-remote`, no clone, no API, no token). */
export async function listRemoteTags(exec: ExecPort, repository: string): Promise<string[]> {
  const output = await exec.run("git", ["ls-remote", "--tags", "--refs", "--", repository], {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  const prefix = "refs/tags/";
  return output.split("\n").flatMap((line) => {
    const ref = line.split("\t")[1];
    return ref?.startsWith(prefix) === true ? [ref.slice(prefix.length)] : [];
  });
}

export interface CheckDeps {
  readonly clock: ClockPort;
  readonly config: UpdateConfig;
  readonly exec: ExecPort;
  readonly installed: string;
  readonly repository: string;
  readonly cacheFile: string;
  readonly force: boolean;
}

async function loadCache(file: string): Promise<UpdateCache | null> {
  try {
    const raw = await readJsonIfExists(file);
    const parsed = cacheSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function saveCache(file: string, cache: UpdateCache): Promise<void> {
  try {
    await writeJsonAtomic(file, cache);
  } catch {
    // A read-only home only costs one more network check next time.
  }
}

function answerOf(
  deps: CheckDeps,
  cache: UpdateCache | null,
  source: CheckSource,
  reason: string | null,
): UpdateCheck {
  const installed = parseVersion(deps.installed);
  const latest = cache?.latestTag == null ? null : parseVersion(cache.latestTag);
  const base = {
    installed: deps.installed,
    latest: latest === null ? null : formatVersion(latest),
    latestTag: latest === null ? null : (cache?.latestTag ?? null),
    repository: deps.repository,
    source,
    checkedAt: cache?.checkedAt ?? null,
    nextCheckAt: nextCheckAt(deps, cache),
  };
  if (installed === null || latest === null) {
    return {
      ...base,
      status: UpdateStatus.Unknown,
      reason:
        reason ??
        (latest === null ? "the repository has no release tag" : "the installed version is unreadable"),
    };
  }
  const newer = compareVersions(latest, installed) > 0;
  return { ...base, status: newer ? UpdateStatus.UpdateAvailable : UpdateStatus.UpToDate, reason };
}

function nextCheckAt(deps: CheckDeps, cache: UpdateCache | null): string | null {
  const times: number[] = [];
  if (cache?.checkedAt != null)
    times.push(Date.parse(cache.checkedAt) + deps.config.checkIntervalHours * MS_PER_HOUR);
  if (cache?.lastFailedAt != null)
    times.push(Date.parse(cache.lastFailedAt) + RETRY_AFTER_FAILURE_MINUTES * MS_PER_MINUTE);
  const last = times.length === 0 ? null : Math.max(...times);
  return last === null ? null : new Date(last).toISOString();
}

/**
 * Is there a release newer than the installed one? A release is a tag `vMAJOR.MINOR.PATCH` of the repository: that is
 * how the project publishes (the commits on the default branch between two tags are not released yet). The answer is
 * cached under `CCA_HOME`; the network is used at most once per `checkIntervalHours`, and after a failure not again
 * for `RETRY_AFTER_FAILURE_MINUTES`. A failure is never an error: the last known answer, or `unknown`, comes back.
 * Nothing is sent about the user: `git ls-remote` of a public address.
 */
export async function checkForUpdate(deps: CheckDeps): Promise<UpdateCheck> {
  const stored = await loadCache(deps.cacheFile);
  const cache = stored !== null && stored.repository === deps.repository ? stored : null;
  if (!deps.config.enabled && !deps.force)
    return {
      ...answerOf(deps, cache, CheckSource.Cache, null),
      status: UpdateStatus.Disabled,
      reason: "update checks are turned off (cca update config --enable)",
    };
  const now = deps.clock.now();
  const checkedAgo = cache?.checkedAt == null ? null : now.getTime() - Date.parse(cache.checkedAt);
  if (!deps.force && checkedAgo !== null && checkedAgo < deps.config.checkIntervalHours * MS_PER_HOUR) {
    return answerOf(deps, cache, CheckSource.Cache, null);
  }
  const failedAgo = cache?.lastFailedAt == null ? null : now.getTime() - Date.parse(cache.lastFailedAt);
  if (!deps.force && failedAgo !== null && failedAgo < RETRY_AFTER_FAILURE_MINUTES * MS_PER_MINUTE) {
    return answerOf(deps, cache, CheckSource.StaleCache, "the repository could not be reached a moment ago");
  }
  try {
    const tag = latestReleaseTag(await listRemoteTags(deps.exec, deps.repository));
    const fresh: UpdateCache = {
      version: 1,
      repository: deps.repository,
      checkedAt: now.toISOString(),
      latestTag: tag?.tag ?? null,
      lastFailedAt: null,
    };
    await saveCache(deps.cacheFile, fresh);
    return answerOf(deps, fresh, CheckSource.Network, null);
  } catch {
    const failed: UpdateCache = {
      version: 1,
      repository: deps.repository,
      checkedAt: cache?.checkedAt ?? null,
      latestTag: cache?.latestTag ?? null,
      lastFailedAt: now.toISOString(),
    };
    await saveCache(deps.cacheFile, failed);
    const reason = "the repository could not be reached";
    return answerOf(deps, failed, cache === null ? CheckSource.None : CheckSource.StaleCache, reason);
  }
}
