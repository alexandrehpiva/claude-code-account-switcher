import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeKeychainServiceNames, serviceNamesFromArgvLog } from "../src/guard/keychain-name-probe.js";

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop() ?? "", { recursive: true, force: true });
});

/**
 * Fake `claude` (sh script) that queries the Keychain through the `security` on PATH, as the real binary does, with
 * the name suffix built from CLAUDE_CONFIG_DIR (SHA-256, 8 hex). `lookups` describes the order and the shape.
 */
async function fakeClaude(lookups: "legacy-then-new" | "new-only" | "renamed"): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cca-probe-test-"));
  roots.push(root);
  await mkdir(root, { recursive: true });
  const script = join(root, "claude");
  const hash = `$(printf %s "$CLAUDE_CONFIG_DIR" | shasum -a 256 | cut -c1-8)`;
  const find = (name: string): string => `security find-generic-password -a "$USER" -w -s "${name}"`;
  const body: Record<typeof lookups, string[]> = {
    "legacy-then-new": [find(`Claude Code-${hash}`), find(`Claude Code-credentials-${hash}`)],
    "new-only": [find(`Claude Code-credentials-${hash}`)],
    renamed: [find(`Claude Code-oauth-${hash}`)],
  };
  await writeFile(script, `#!/bin/sh\n${body[lookups].join("\n")}\nexit 1\n`);
  await chmod(script, 0o755);
  return script;
}

describe("Keychain item name probe", () => {
  it("given a binary that queries the name in the old format (-credentials suffix, no legacy item), when probing, then it passes", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("new-only"));
    expect(result.observed).toEqual([result.expected]);
    expect(result.ok).toBe(true);
  });

  it("given a binary that queries the legacy name first and then the current one (the 2.1.339 shape), when probing, then it passes", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("legacy-then-new"));
    expect(result.observed).toHaveLength(2);
    expect(result.observed).toContain(result.expected);
    expect(result.ok).toBe(true);
  });

  it("given a binary that now queries a different name, when probing, then it fails (swap stays paused)", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("renamed"));
    expect(result.observed.length).toBeGreaterThan(0);
    expect(result.observed).not.toContain(result.expected);
    expect(result.ok).toBe(false);
  });

  it("given a binary that never calls security, when probing, then it fails with an empty list", async () => {
    const root = await mkdtemp(join(tmpdir(), "cca-probe-test-"));
    roots.push(root);
    const script = join(root, "claude");
    await writeFile(script, "#!/bin/sh\nexit 0\n");
    await chmod(script, 0o755);
    const result = await probeKeychainServiceNames(script);
    expect(result.observed).toEqual([]);
    expect(result.ok).toBe(false);
  });

  it("given the argument log, when parsed, then it returns only the service of the find-generic-password queries", () => {
    const log = [
      "find-generic-password",
      "-a",
      "u",
      "-w",
      "-s",
      "Claude Code-credentials",
      "--cca-argv-end--",
      "add-generic-password",
      "-s",
      "other",
      "--cca-argv-end--",
      "",
    ].join("\n");
    expect(serviceNamesFromArgvLog(log)).toEqual(["Claude Code-credentials"]);
  });
});
