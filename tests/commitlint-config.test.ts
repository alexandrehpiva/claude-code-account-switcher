import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const BIN = join(import.meta.dirname, "..", "node_modules", ".bin", "commitlint");

function lint(message: string): { status: number | null; output: string } {
  const run = spawnSync(BIN, [], { input: message, encoding: "utf8", cwd: join(import.meta.dirname, "..") });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}

const SPAWN_TIMEOUT_MS = 60_000;

describe("commit message rules", { timeout: SPAWN_TIMEOUT_MS }, () => {
  it("given a clean conventional message, when linted, then it is accepted", () => {
    expect(
      lint("feat(auto): add a preventive exit\n\nThe projection avoids hitting the limit.\n").status,
    ).toBe(0);
  });

  it.each([
    ["a Co-Authored-By trailer", "fix: handle a refusal\n\nCo-Authored-By: Someone <someone@example.com>\n"],
    ["a generated-with line", "fix: handle a refusal\n\nGenerated with Claude Code\n"],
    ["a tool link", "fix: handle a refusal\n\nhttps://claude.com/claude-code\n"],
    ["a robot emoji", "fix: handle a refusal\n\n\u{1F916} done\n"],
  ])("given %s, when linted, then it is rejected", (_name, message) => {
    const result = lint(message);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("tool signature");
  });
});
