import { basename } from "node:path";
import type { CommandRunner } from "../auto/command-runner.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { SwapStateStore, swapStatePath } from "../swap/state-store.js";
import { StalledSessionStore } from "./stalled-sessions.js";
import { parseStopEvent } from "./stop-event.js";

const CLAUDE_PROGRAM = "claude";
const MAX_ANCESTORS = 5;

export interface RecordDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** `ps`, to find the `claude` process among the hook's ancestors. Absent = the pid is used as given. */
  readonly commands?: CommandRunner;
}

/**
 * The hook runs as a child of Claude Code, maybe through a shell. The pid that matters is the `claude` process
 * (it is what tells whether the session is still open), so this walks up from the hook's parent until a process
 * named `claude` is found. Nothing found (or `ps` failing) keeps the pid that was given.
 */
export async function resolveClaudePid(pid: number, commands: CommandRunner | undefined): Promise<number> {
  if (commands === undefined) return pid;
  let current = pid;
  for (let hop = 0; hop < MAX_ANCESTORS; hop += 1) {
    let line: string;
    try {
      line = (await commands.run("ps", ["-o", "ppid=,comm=", "-p", String(current)])).trim();
    } catch {
      return pid;
    }
    const space = line.indexOf(" ");
    if (space < 0) return pid;
    const parent = Number(line.slice(0, space));
    const program = line.slice(space + 1).trim();
    if (basename(program) === CLAUDE_PROGRAM) return current;
    if (!Number.isInteger(parent) || parent <= 1) return pid;
    current = parent;
  }
  return pid;
}

async function activeAccountOf(paths: CcaPaths): Promise<string | null> {
  try {
    return (await new SwapStateStore(swapStatePath(paths)).load()).activeAccountId;
  } catch {
    return null;
  }
}

/**
 * Records the session of a StopFailure event. Returns true when something was written; false when the event had no
 * usable session id. Never throws on a bad event: the hook must not fail because of what it was handed.
 */
export async function recordStalledSession(
  deps: RecordDeps,
  rawEvent: string,
  pid: number | null,
): Promise<boolean> {
  const event = parseStopEvent(rawEvent);
  if (event === null) return false;
  const claudePid = pid === null ? null : await resolveClaudePid(pid, deps.commands);
  await new StalledSessionStore(deps.paths.stalledSessionsFile, deps.clock).record({
    sessionId: event.sessionId,
    cwd: event.cwd,
    transcriptPath: event.transcriptPath,
    pid: claudePid,
    accountId: await activeAccountOf(deps.paths),
    at: deps.clock.now().toISOString(),
    errorType: event.errorType,
  });
  return true;
}

/**
 * Records a stopped session that an external client names directly (`cca limit-hit --session`): only the session id
 * and the folder, never any conversation content. Returns false when the id is not usable.
 */
export async function recordClientSession(
  deps: RecordDeps,
  sessionId: string,
  cwd: string,
  pid: number | null,
): Promise<boolean> {
  return recordStalledSession(deps, JSON.stringify({ session_id: sessionId, cwd }), pid);
}
