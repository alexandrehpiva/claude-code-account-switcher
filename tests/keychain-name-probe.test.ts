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
 * `claude` de mentira (script sh) que consulta o Keychain pelo `security` do PATH, como o binário real faz, com o
 * sufixo do nome montado a partir de CLAUDE_CONFIG_DIR (SHA-256, 8 hex). `lookups` descreve a ordem e a forma.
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

describe("sonda do nome do item do Keychain", () => {
  it("dado um binário que consulta o nome no formato antigo (suffix -credentials, sem item legado), quando sonda, então aprova", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("new-only"));
    expect(result.observed).toEqual([result.expected]);
    expect(result.ok).toBe(true);
  });

  it("dado um binário que consulta primeiro o nome legado e depois o atual (forma do 2.1.339), quando sonda, então aprova", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("legacy-then-new"));
    expect(result.observed).toHaveLength(2);
    expect(result.observed).toContain(result.expected);
    expect(result.ok).toBe(true);
  });

  it("dado um binário que passou a consultar outro nome, quando sonda, então reprova (a troca continua pausando)", async () => {
    const result = await probeKeychainServiceNames(await fakeClaude("renamed"));
    expect(result.observed.length).toBeGreaterThan(0);
    expect(result.observed).not.toContain(result.expected);
    expect(result.ok).toBe(false);
  });

  it("dado um binário que nunca chama o security, quando sonda, então reprova com lista vazia", async () => {
    const root = await mkdtemp(join(tmpdir(), "cca-probe-test-"));
    roots.push(root);
    const script = join(root, "claude");
    await writeFile(script, "#!/bin/sh\nexit 0\n");
    await chmod(script, 0o755);
    const result = await probeKeychainServiceNames(script);
    expect(result.observed).toEqual([]);
    expect(result.ok).toBe(false);
  });

  it("dado o registro de argumentos, quando interpreta, então devolve só o serviço das consultas find-generic-password", () => {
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
      "outro",
      "--cca-argv-end--",
      "",
    ].join("\n");
    expect(serviceNamesFromArgvLog(log)).toEqual(["Claude Code-credentials"]);
  });
});
