import { cp, realpath, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { ExecError, type ExecPort } from "./exec-port.js";
import { parseVersion } from "./version.js";

const GIT_TIMEOUT_MS = 30_000;
const FETCH_TIMEOUT_MS = 120_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;
const REMOTE = "origin";
const DIST = "dist";
const DIST_BACKUP = "dist.cca-previous";
const BUILT_ENTRY = join(DIST, "cli", "main.js");

/** Why an update was not applied (or could not be). Stable codes; the text is for people. */
export const Blocker = {
  NotGitCheckout: "not-a-git-checkout",
  NoOrigin: "no-origin",
  RepositoryMismatch: "repository-mismatch",
  DirtyTree: "dirty-tree",
  DetachedHead: "detached-head",
  NotOnDefaultBranch: "not-on-default-branch",
  DefaultBranchUnknown: "default-branch-unknown",
} as const;
export type Blocker = (typeof Blocker)[keyof typeof Blocker];

const BLOCKER_TEXT: Record<Blocker, string> = {
  [Blocker.NotGitCheckout]:
    "this install is not a git checkout of the repository; reinstall from a clone (see the install guide)",
  [Blocker.NoOrigin]: "the checkout has no `origin` remote",
  [Blocker.RepositoryMismatch]:
    "`origin` is not the repository the update check looks at; point them at the same address (`git remote set-url origin <url>` or `cca update config --repository <url>`)",
  [Blocker.DirtyTree]:
    "the checkout has local changes (modified or untracked files); commit or stash them first. Nothing was touched",
  [Blocker.DetachedHead]: "the checkout is on a detached HEAD, not on the default branch",
  [Blocker.NotOnDefaultBranch]: "the checkout is not on the repository's default branch",
  [Blocker.DefaultBranchUnknown]: "the default branch of `origin` could not be determined",
};

export interface Inspection {
  readonly blockers: readonly Blocker[];
  readonly branch: string | null;
  readonly defaultBranch: string | null;
  readonly head: string | null;
  readonly originUrl: string | null;
}

async function git(
  exec: ExecPort,
  root: string,
  args: readonly string[],
  timeoutMs = GIT_TIMEOUT_MS,
): Promise<string> {
  return (await exec.run("git", ["-C", root, ...args], { timeoutMs })).trim();
}

async function tryGit(exec: ExecPort, root: string, args: readonly string[]): Promise<string | null> {
  try {
    return await git(exec, root, args);
  } catch {
    return null;
  }
}

async function defaultBranchOf(exec: ExecPort, root: string): Promise<string | null> {
  const symbolic = await tryGit(exec, root, ["symbolic-ref", "--short", `refs/remotes/${REMOTE}/HEAD`]);
  if (symbolic?.startsWith(`${REMOTE}/`)) return symbolic.slice(REMOTE.length + 1);
  for (const name of ["main", "master"]) {
    if (
      (await tryGit(exec, root, ["rev-parse", "--verify", "-q", `refs/remotes/${REMOTE}/${name}`])) !== null
    ) {
      return name;
    }
  }
  return null;
}

/**
 * Can this install be updated without losing anything? Read-only: it only asks git. Every blocker is a reason to
 * leave the install exactly as it is.
 */
export async function inspectInstall(exec: ExecPort, root: string, repository: string): Promise<Inspection> {
  const top = await tryGit(exec, root, ["rev-parse", "--show-toplevel"]);
  const isCheckout =
    top !== null && (await realpath(top).catch(() => top)) === (await realpath(root).catch(() => root));
  if (!isCheckout) {
    return {
      blockers: [Blocker.NotGitCheckout],
      branch: null,
      defaultBranch: null,
      head: null,
      originUrl: null,
    };
  }
  const blockers: Blocker[] = [];
  const originUrl = await tryGit(exec, root, ["remote", "get-url", REMOTE]);
  if (originUrl === null) blockers.push(Blocker.NoOrigin);
  else if (originUrl !== repository) blockers.push(Blocker.RepositoryMismatch);
  const status = await tryGit(exec, root, ["status", "--porcelain"]);
  if (status === null || status !== "") blockers.push(Blocker.DirtyTree);
  const branch = await tryGit(exec, root, ["symbolic-ref", "--short", "-q", "HEAD"]);
  const defaultBranch = await defaultBranchOf(exec, root);
  if (branch === null) blockers.push(Blocker.DetachedHead);
  if (defaultBranch === null) blockers.push(Blocker.DefaultBranchUnknown);
  else if (branch !== null && branch !== defaultBranch) blockers.push(Blocker.NotOnDefaultBranch);
  return {
    blockers,
    branch,
    defaultBranch,
    head: await tryGit(exec, root, ["rev-parse", "HEAD"]),
    originUrl,
  };
}

export function describeBlocker(blocker: Blocker): string {
  return BLOCKER_TEXT[blocker];
}

export const ApplyStatus = {
  Updated: "updated",
  AlreadyCurrent: "already-current",
  Refused: "refused",
  /** The build failed and the previous revision and `dist` are back. */
  Restored: "restored",
  /** The build failed and the previous state could not be put back in full: needs a person. */
  RestoreFailed: "restore-failed",
  DryRun: "dry-run",
} as const;
export type ApplyStatus = (typeof ApplyStatus)[keyof typeof ApplyStatus];

export interface ApplyResult {
  readonly status: ApplyStatus;
  readonly tag: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly blockers: readonly Blocker[];
  readonly messages: readonly string[];
}

export interface ApplyDeps {
  readonly exec: ExecPort;
  readonly root: string;
  readonly repository: string;
  /** Release tag to move to (`vMAJOR.MINOR.PATCH`). */
  readonly tag: string;
  readonly dryRun: boolean;
}

function result(
  deps: ApplyDeps,
  status: ApplyStatus,
  fields: Partial<Pick<ApplyResult, "from" | "to" | "blockers">>,
  messages: readonly string[],
): ApplyResult {
  return {
    status,
    tag: deps.tag,
    from: fields.from ?? null,
    to: fields.to ?? null,
    blockers: fields.blockers ?? [],
    messages,
  };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Moves a git checkout of the repository to a release tag: fetch, fast-forward only, `pnpm install --frozen-lockfile`,
 * `pnpm build`. It starts only when the tree is clean and on the default branch, so no local change can be lost, and
 * a merge that is not a fast-forward is refused before anything moves. If the install or the build fails, the checkout
 * goes back to the revision it was on (`git reset --keep`, which itself refuses to drop a local change) and `dist`
 * is put back from a copy taken before the build.
 */
export async function applyUpdate(deps: ApplyDeps): Promise<ApplyResult> {
  const { exec, root, tag } = deps;
  if (parseVersion(tag) === null || !tag.startsWith("v")) {
    return result(deps, ApplyStatus.Refused, {}, [`"${tag}" is not a release tag (vMAJOR.MINOR.PATCH).`]);
  }
  const inspection = await inspectInstall(exec, root, deps.repository);
  if (inspection.blockers.length > 0 || inspection.head === null) {
    return result(deps, ApplyStatus.Refused, { blockers: inspection.blockers }, [
      ...inspection.blockers.map((blocker) => `Cannot update: ${describeBlocker(blocker)}.`),
    ]);
  }
  const previous = inspection.head;
  try {
    await git(exec, root, ["fetch", "--tags", REMOTE], FETCH_TIMEOUT_MS);
  } catch {
    return result(deps, ApplyStatus.Refused, { from: previous }, [
      "Could not fetch from the repository; nothing was changed.",
    ]);
  }
  const target = await tryGit(exec, root, ["rev-parse", "--verify", "-q", `refs/tags/${tag}^{commit}`]);
  if (target === null) {
    return result(deps, ApplyStatus.Refused, { from: previous }, [
      `The tag ${tag} is not in the repository; nothing was changed.`,
    ]);
  }
  if (target === previous) {
    return result(deps, ApplyStatus.AlreadyCurrent, { from: previous, to: target }, [`Already on ${tag}.`]);
  }
  if ((await tryGit(exec, root, ["merge-base", "--is-ancestor", previous, target])) === null) {
    return result(deps, ApplyStatus.Refused, { from: previous }, [
      `${tag} is not a fast-forward of this checkout (it has commits that are not in the release). Nothing was changed.`,
    ]);
  }
  if (deps.dryRun) {
    return result(deps, ApplyStatus.DryRun, { from: previous, to: target }, [
      `Would fast-forward ${inspection.branch ?? "HEAD"} to ${tag}, run pnpm install --frozen-lockfile and pnpm build, and restore everything if either fails.`,
    ]);
  }

  const dist = join(root, DIST);
  const backup = join(root, DIST_BACKUP);
  await rm(backup, { recursive: true, force: true });
  const hadDist = await exists(dist);
  if (hadDist) await cp(dist, backup, { recursive: true });
  try {
    await git(exec, root, ["merge", "--ff-only", `refs/tags/${tag}`]);
  } catch {
    await rm(backup, { recursive: true, force: true });
    return result(deps, ApplyStatus.Refused, { from: previous }, [
      "The fast-forward was refused; nothing was changed.",
    ]);
  }
  try {
    await exec.run("pnpm", ["install", "--frozen-lockfile"], { cwd: root, timeoutMs: BUILD_TIMEOUT_MS });
    await exec.run("pnpm", ["build"], { cwd: root, timeoutMs: BUILD_TIMEOUT_MS });
    if (!(await exists(join(root, BUILT_ENTRY)))) throw new ExecError("the build produced no output", null);
  } catch {
    return restore(deps, previous, target, hadDist);
  }
  await rm(backup, { recursive: true, force: true });
  return result(deps, ApplyStatus.Updated, { from: previous, to: target }, [
    `Updated to ${tag}. Scheduled jobs pick up the new build on their next run; a running local router keeps the old code until it is restarted (cca router stop, then cca router start).`,
  ]);
}

/** The install or the build failed after the checkout moved: put the previous revision and `dist` back. */
async function restore(
  deps: ApplyDeps,
  previous: string,
  target: string,
  hadDist: boolean,
): Promise<ApplyResult> {
  const { exec, root } = deps;
  const messages = [`The install or the build of ${deps.tag} failed.`];
  let complete = true;
  try {
    await git(exec, root, ["reset", "--keep", previous]);
    messages.push("The checkout is back on the previous revision.");
  } catch {
    complete = false;
    messages.push(`Could not move the checkout back; run: git -C <install> reset --keep ${previous}`);
  }
  const dist = join(root, DIST);
  const backup = join(root, DIST_BACKUP);
  if (hadDist && (await exists(backup))) {
    try {
      await rm(dist, { recursive: true, force: true });
      await rename(backup, dist);
      messages.push("The previous build (dist) is back.");
    } catch {
      complete = false;
      messages.push(`Could not put dist back; the copy is in ${DIST_BACKUP}.`);
    }
  }
  if (!hadDist) await rm(dist, { recursive: true, force: true });
  if (complete) {
    try {
      await exec.run("pnpm", ["install", "--frozen-lockfile"], { cwd: root, timeoutMs: BUILD_TIMEOUT_MS });
    } catch {
      messages.push(
        "The dependencies could not be reinstalled for the previous revision; run pnpm install --frozen-lockfile.",
      );
    }
  }
  return result(
    deps,
    complete ? ApplyStatus.Restored : ApplyStatus.RestoreFailed,
    { from: previous, to: target },
    messages,
  );
}
