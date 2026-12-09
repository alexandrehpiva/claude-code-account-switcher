import { mkdir, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CommandRunner } from "../auto/command-runner.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import type { AccountChooser } from "../launcher/ports.js";
import {
  GuardEventType,
  HEAL_ALLOWED_TOOLS,
  HEAL_BRANCH_PREFIX,
  HEAL_DENIED_TOOLS,
  HEAL_RETRY_INTERVAL_MS,
} from "./constants.js";
import type { GuardService } from "./guard-service.js";
import type { GuardPause } from "./guard-state.js";

/** Launches a background process detached from its parent, with output going to a file. A fake in tests. */
export interface DetachedLauncher {
  launch(request: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly logFile: string;
  }): Promise<{ readonly pid: number | null }>;
}

export const realDetachedLauncher: DetachedLauncher = {
  async launch(request) {
    const { spawn } = await import("node:child_process");
    await mkdir(join(request.logFile, ".."), { recursive: true, mode: 0o700 });
    const log = await open(request.logFile, "a", 0o600);
    try {
      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
      });
      child.on("error", () => undefined);
      child.unref();
      return { pid: child.pid ?? null };
    } finally {
      await log.close();
    }
  },
};

export interface HealDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly service: GuardService;
  /** Runs `git` (worktree). A fake in tests. */
  readonly commands: CommandRunner;
  readonly launcher: DetachedLauncher;
  /** Same account choice as `cca run --auto`: without an account with headroom, the session would be born and die at once. */
  readonly chooser: AccountChooser;
  /** The cca repository (where `main` and `dist/` live). */
  readonly repoRoot: string;
  /** Folder that receives the fix worktree. */
  readonly worktreeRoot: string;
  readonly nodePath: string;
  /** `dist/cli/main.js` of the main repository (the `cca run` launcher and `guard check`). */
  readonly mainScript: string;
  readonly log: (line: string) => void;
}

export interface HealResult {
  readonly started: boolean;
  readonly message: string;
}

const SKILL_ENTRY: readonly string[] = ["skills", "claude-accounts", "SKILL.md"];
const SKILL_REFERENCES_DIR: readonly string[] = ["skills", "claude-accounts", "references"];

/** Reads the `claude-accounts` skill shipped in the repository: `SKILL.md` first, then `references/*.md` in name order. */
export async function readSkillText(repoRoot: string): Promise<string> {
  const files = [join(repoRoot, ...SKILL_ENTRY)];
  try {
    const references = (await readdir(join(repoRoot, ...SKILL_REFERENCES_DIR)))
      .filter((name) => name.endsWith(".md"))
      .sort();
    files.push(...references.map((name) => join(repoRoot, ...SKILL_REFERENCES_DIR, name)));
  } catch {
    // no references folder: the prompt continues with SKILL.md only
  }
  const parts: string[] = [];
  for (const file of files) {
    try {
      parts.push(await readFile(file, "utf8"));
    } catch {
      // missing skill file: the prompt continues with the fixed rules only
    }
  }
  return parts.join("\n\n---\n\n");
}

export interface HealPromptInput {
  readonly version: string;
  readonly pause: GuardPause;
  readonly repoRoot: string;
  readonly worktree: string;
  readonly branch: string;
  readonly mainScript: string;
  readonly nodePath: string;
  readonly skillText: string;
}

/** Prompt of the self-heal session, in English. No secrets: version, reason, check diagnostics and the skill. */
export function buildHealPrompt(input: HealPromptInput): string {
  const cca = `${input.nodePath} ${input.mainScript}`;
  return `You are the self-healer of the cca guard (Claude Code Account Switcher). Claude Code ${input.version} changed something that account swapping depends on, and the guard paused auto-swap.

REASON FOR THE PAUSE: ${input.pause.reason}
CHECK DIAGNOSTIC (guard output):
${input.pause.detail}

DATA
- Main repository (main branch, with dist/): ${input.repoRoot}
- Your worktree (you are already in it): ${input.worktree}, on branch ${input.branch}
- cca from the main repository: ${cca}

WHAT TO DO (in this order)
1. Read the skill below (internals, invariants, diagnostics, playbook). Find out what changed in the ${input.version} binary (strings, marks, behaviour in the labs under src/guard/lab (results in docs/lab/swap/RESULTS.md)).
2. Fix the cca code in your worktree so it matches Claude Code ${input.version} again (marks in src/guard/constants.ts, Keychain item format in src/keychain, rewrite logic in src/swap), without removing any existing feature and respecting the hard rules in the repository docs.
3. In the worktree: run "pnpm install --frozen-lockfile --prefer-offline" (the worktree starts without node_modules), make the fix, run "pnpm check" until it is green, then "pnpm build" and "${input.nodePath} ${input.worktree}/dist/cli/main.js guard check --force --no-heal" against the new binary until it passes. Commit on the branch.
4. If everything passed: merge branch ${input.branch} into main of the main repository (git -C ${input.repoRoot} merge --no-ff ${input.branch}), run "pnpm -C ${input.repoRoot} build", then "${cca} guard check --force --no-heal" and "${cca} guard resume", and send a summary of what changed with "${cca} guard notify --text '<short summary in English>'".
5. If you could NOT fix it: do not merge, leave it paused and send the diagnosis (what changed, what you tried, what is missing) with "${cca} guard notify --text '<short diagnosis in English>'".

LIMITS (always apply)
- NEVER run a real swap (cca swap, cca auto --apply), a login, or touch the real Keychain, ~/.claude.json, ~/.claude or ~/.claude-accounts beyond what cca itself does in the commands above. Labs use fictional accounts.
- NEVER push, never touch other repositories, never ask for a secret, never write a secret to a log, commit or text.
- Conventional Commits in English, with no tool signature and no Co-Authored-By trailer.
- Code and text in English. No regex or word lists to interpret natural language.
- Tools allowed for you: ${HEAL_ALLOWED_TOOLS.join(", ")}. Denied: ${HEAL_DENIED_TOOLS.join(", ")}. Nothing else.

SKILL claude-accounts
${input.skillText === "" ? "(skill not found in the repository; follow only the rules above and the repository docs)" : input.skillText}
`;
}

/**
 * Self-heal: only while swapping is paused and only once per version. The version is marked BEFORE launching (a
 * launch failure does not turn into a retry loop). Creates the `guard/fix-<version>` worktree and starts, in the
 * background, a headless Claude session through the launcher (`cca run --auto`), on the account with headroom.
 * It never runs a real swap and never pushes.
 */
export async function healOnce(deps: HealDeps): Promise<HealResult> {
  const { service } = deps;
  const state = await service.store.load();
  if (state.paused === null) {
    return { started: false, message: "Swapping is not paused; self-heal only runs while paused." };
  }
  const pause = state.paused;
  if (pause.version === null) {
    return {
      started: false,
      message: "The pause has no Claude Code version attached; run cca guard check --force first.",
    };
  }
  const version = pause.version;
  if (state.healed.includes(version)) {
    return {
      started: false,
      message: `Self-heal was already attempted for Claude Code ${version}; not trying again (once per version).`,
    };
  }
  const branch = `${HEAL_BRANCH_PREFIX}${version}`;
  const worktree = join(deps.worktreeRoot, `guard-fix-${version}`);

  // Without a Claude account with headroom the session cannot open: wait, without spending the version's attempt (at most 1 lookup per hour).
  const deferred = state.healDeferred?.[version];
  if (
    deferred !== undefined &&
    deps.clock.now().getTime() - Date.parse(deferred.at) < HEAL_RETRY_INTERVAL_MS
  ) {
    return {
      started: false,
      message: `Self-heal for Claude Code ${version} is waiting for an account with headroom; next lookup 1 hour after the last one (${deferred.at}).`,
    };
  }
  const choice = await deps.chooser.choose(worktree, "background");
  if (choice.accountId === null) {
    await service.store.save({
      ...state,
      healDeferred: {
        ...state.healDeferred,
        [version]: { at: deps.clock.now().toISOString(), reason: "no-account" },
      },
    });
    await service.record({
      type: GuardEventType.Heal,
      action: "deferred",
      reason: pause.reason,
      claudeVersion: version,
      message: "self-heal deferred: no Claude account with headroom right now; will try again within 1 hour",
    });
    return {
      started: false,
      message: `No Claude account with headroom right now; self-heal for ${version} is left for the next lookup (the attempt was not spent).`,
    };
  }
  const { [version]: _cleared, ...stillDeferred } = state.healDeferred ?? {};
  await service.store.save({ ...state, healed: [...state.healed, version], healDeferred: stillDeferred });
  try {
    await deps.commands.run("git", ["-C", deps.repoRoot, "worktree", "add", worktree, "-b", branch, "main"]);
  } catch {
    await service.record({
      type: GuardEventType.Heal,
      action: "failed",
      reason: pause.reason,
      claudeVersion: version,
      message: "could not create the self-heal worktree",
    });
    await service.notify(
      `cca guard: could not even start self-heal for Claude Code ${version} (the worktree did not open). Swapping stays paused; see: cca guard status.`,
    );
    return { started: false, message: "Could not create the self-heal worktree." };
  }

  const prompt = buildHealPrompt({
    version,
    pause,
    repoRoot: deps.repoRoot,
    worktree,
    branch,
    mainScript: deps.mainScript,
    nodePath: deps.nodePath,
    skillText: await readSkillText(deps.repoRoot),
  });
  const logFile = join(deps.paths.guardHealDir, `heal-${version}.log`);
  const args = [
    deps.mainScript,
    "run",
    "--auto",
    "--urgency",
    "background",
    "--quiet",
    "--folder",
    worktree,
    "--",
    "claude",
    "-p",
    prompt,
    "--permission-mode",
    "acceptEdits",
    "--allowedTools",
    HEAL_ALLOWED_TOOLS.join(" "),
    "--disallowedTools",
    HEAL_DENIED_TOOLS.join(" "),
  ];
  const { pid } = await deps.launcher.launch({ command: deps.nodePath, args, cwd: worktree, logFile });
  await service.record({
    type: GuardEventType.Heal,
    action: "started",
    reason: pause.reason,
    claudeVersion: version,
    message: `self-heal started in the background (branch ${branch}${pid === null ? "" : `, pid ${pid}`}); log at ${logFile}`,
  });
  deps.log(`guard: self-heal started for Claude Code ${version} (log: ${logFile}).`);
  return { started: true, message: `Self-heal started in the background for Claude Code ${version}.` };
}
