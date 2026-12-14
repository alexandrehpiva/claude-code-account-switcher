import { lstat, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

export const SKILL_NAME = "claude-accounts";

export const SkillKind = {
  /** `~/.claude/skills/claude-accounts` links to the checkout: it is always current after an update. */
  Symlink: "symlink",
  /** A copy: it goes stale until it is copied again. */
  Copy: "copy",
  Missing: "missing",
} as const;
export type SkillKind = (typeof SkillKind)[keyof typeof SkillKind];

export interface SkillStatus {
  readonly kind: SkillKind;
  readonly path: string;
  /** Same content as the checkout's skill (a link to it counts); null when missing. */
  readonly current: boolean | null;
}

/** How the skill is installed for Claude Code and whether it matches the checkout's. Read-only. */
export async function skillStatus(userHome: string, root: string): Promise<SkillStatus> {
  const path = join(userHome, ".claude", "skills", SKILL_NAME);
  const shipped = join(root, "skills", SKILL_NAME);
  const info = await lstat(path).catch(() => null);
  if (info === null) return { kind: SkillKind.Missing, path, current: null };
  if (info.isSymbolicLink()) {
    const [target, source] = await Promise.all([
      realpath(path).catch(() => null),
      realpath(shipped).catch(() => null),
    ]);
    return { kind: SkillKind.Symlink, path, current: target !== null && target === source };
  }
  const [installed, source] = await Promise.all([
    readFile(join(path, "SKILL.md"), "utf8").catch(() => null),
    readFile(join(shipped, "SKILL.md"), "utf8").catch(() => null),
  ]);
  return { kind: SkillKind.Copy, path, current: installed !== null && installed === source };
}
