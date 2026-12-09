import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerRegistryCommands } from "../src/cli/registry-commands.js";
import type { ProcessRequest, ProcessRunner } from "../src/meter/usage-source.js";
import {
  FakeClock,
  makeSandbox,
  NOW,
  OAUTH_A,
  OAUTH_B,
  OAUTH_C,
  PLANTED_VALUES,
  type Sandbox,
  writeClaudeJson,
} from "./registry-support.js";

class FakeRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  constructor(private readonly output: string | null) {}
  async run(request: ProcessRequest): Promise<string> {
    this.requests.push(request);
    if (this.output === null) throw new Error(`falha com ${PLANTED_VALUES[3]} no texto`);
    return this.output;
  }
}

const USAGE_OUTPUT = [
  "Current session: 40% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)",
  "Current week (all models): 20% used · resets Dec 12 at 9:30am (America/Sao_Paulo)",
].join("\n");

async function allFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

describe("cli: comandos de registro, medidor e política", () => {
  let box: Sandbox;
  let clock: FakeClock;
  let output: string[];
  let errors: string[];

  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
    output = [];
    errors = [];
    await writeClaudeJson(box.folder("claude-1"), OAUTH_A);
    await writeClaudeJson(box.folder("claude-3"), OAUTH_A); // mesma conta real da claude-1
    await writeClaudeJson(box.folder("claude-2"), OAUTH_B);
    await writeClaudeJson(box.folder("claude-4"), OAUTH_C);
    await writeClaudeJson(box.folder("sem-login"), null);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  async function run(args: string[], runner: ProcessRunner = new FakeRunner(USAGE_OUTPUT)): Promise<number> {
    const program = new Command("cca");
    program.exitOverride();
    program.configureOutput({
      writeOut: (text) => output.push(text),
      writeErr: (text) => errors.push(text),
    });
    registerRegistryCommands(program, {
      paths: box.paths,
      clock,
      runner,
      write: (text) => output.push(text),
      claudeCommand: "claude",
      timeZone: "America/Sao_Paulo",
      limitGuardDir: join(box.userHome, ".claude", "limit-guard"),
    });
    try {
      await program.parseAsync(["node", "cca", ...args]);
      return 0;
    } catch (error) {
      return typeof error === "object" && error !== null && "exitCode" in error
        ? Number((error as { exitCode: number }).exitCode)
        : 99;
    }
  }

  const discoverArgs = () => [
    "discover",
    "--folder",
    box.folder("claude-1"),
    box.folder("claude-2"),
    box.folder("claude-3"),
    box.folder("claude-4"),
    box.folder("sem-login"),
  ];
  const text = () => output.join("\n");

  it("dado pasta sem login, quando roda discover sem --save, então mostra 'sem login' e não grava nada", async () => {
    // When
    const code = await run(["discover", "--folder", box.folder("sem-login")]);

    // Then
    expect(code).toBe(0);
    expect(text()).toContain("sem login");
    expect(await allFiles(box.home)).toEqual([]);
  });

  it("dado quatro pastas e duas da mesma conta, quando roda discover --save, então registra 4 e avisa a duplicada", async () => {
    // When
    const code = await run([...discoverArgs(), "--save"]);

    // Then
    expect(code).toBe(0);
    expect(text()).toContain("Atenção: há pastas com a mesma conta real");
    const registry = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    expect(registry.accounts.map((account: { id: string }) => account.id)).toEqual([
      "claude-1",
      "claude-2",
      "claude-3",
      "claude-4",
    ]);
    expect(registry.duplicateGroups[0].accountIds).toEqual(["claude-1", "claude-3"]);
  });

  it("dado registro, quando roda status --live, então agrupa duplicadas, mede uma vez por conta real e mostra folga", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;
    const runner = new FakeRunner(USAGE_OUTPUT);

    // When
    const code = await run(["status", "--live"], runner);

    // Then
    expect(code).toBe(0);
    expect(runner.requests).toHaveLength(3); // claude-1 e claude-3 são a mesma conta real
    expect(text()).toContain("Contas do Claude Code: 4 (3 contas reais)");
    expect(text()).toContain("Folga de 60%");
    expect(text()).toContain("claude-1, claude-3 são a mesma conta real");
  });

  it("dado status sem --live, quando não há cache nem arquivo, então nunca roda o claude e diz como medir", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;
    const runner = new FakeRunner(USAGE_OUTPUT);

    // When
    const code = await run(["status"], runner);

    // Then
    expect(code).toBe(0);
    expect(runner.requests).toHaveLength(0);
    expect(text()).toContain("Uso não medido agora.");
    expect(text()).toContain("cca status --live");
  });

  it("dado fonte que falha, quando roda status --live, então o status sai com código 0 e marca não medido", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;

    // When
    const code = await run(["status", "--live", "--json"], new FakeRunner(null));

    // Then
    expect(code).toBe(0);
    const report = JSON.parse(text());
    expect(report.version).toBe(1);
    expect(report.accounts.every((account: { state: string }) => account.state === "unmeasured")).toBe(true);
  });

  it("dado usos medidos, quando roda choose, então escolhe a de maior folga e explica as exclusões", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    await mkdir(join(box.home, "meter-input"), { recursive: true });
    await writeFile(
      join(box.home, "meter-input", "claude-2.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.10\nanthropic-ratelimit-unified-5h-reset: 1798588800\n",
    );
    await writeFile(
      join(box.home, "meter-input", "claude-1.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.90\nanthropic-ratelimit-unified-5h-reset: 1798588800\n",
    );
    output.length = 0;

    // When
    const code = await run(["choose", join(box.userHome, "work", "app"), "--json"]);

    // Then
    expect(code).toBe(0);
    const choice = JSON.parse(text());
    expect(choice.accountId).toBe("claude-2");
    expect(choice.policyIsProposal).toBe(true);
    const excluded = Object.fromEntries(
      choice.excluded.map((entry: { accountId: string; reason: string }) => [entry.accountId, entry.reason]),
    );
    expect(excluded["claude-4"]).toContain("Não pode");
    expect(excluded["claude-3"]).toContain("mesma conta real");
  });

  it("dado reserva, quando segundo plano escolhe, então pula a reservada; depois de liberar, volta", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    await mkdir(join(box.home, "meter-input"), { recursive: true });
    await writeFile(
      join(box.home, "meter-input", "claude-2.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.10\nanthropic-ratelimit-unified-5h-reset: 1798588800\n",
    );
    await writeFile(
      join(box.home, "meter-input", "claude-4.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.50\nanthropic-ratelimit-unified-5h-reset: 1798588800\n",
    );
    const folder = join(box.userHome, "hobby");

    // When
    expect(await run(["reserve", "claude-2", "--holder", "owner-session", "--minutes", "30"])).toBe(0);
    output.length = 0;
    await run(["choose", folder, "--urgency", "background", "--json"]);
    const during = JSON.parse(text());
    output.length = 0;
    expect(await run(["release", "claude-2"])).toBe(0);
    output.length = 0;
    await run(["choose", folder, "--urgency", "background", "--json"]);
    const after = JSON.parse(text());

    // Then
    expect(during.accountId).toBe("claude-4");
    expect(after.accountId).toBe("claude-2");
  });

  it("dado conta desconhecida, quando reserva, então erro em português e código 1", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);

    // When
    const code = await run(["reserve", "nao-existe"]);

    // Then
    expect(code).toBe(1);
    expect(errors.join("")).toContain('Não conheço a conta "nao-existe"');
  });

  it("dado política proposta, quando roda policy show e check, então diz que é proposta e decide por pasta", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;

    // When
    await run(["policy", "show"]);
    const shown = text();
    output.length = 0;
    await run(["policy", "check", join(box.userHome, "work", "x"), "claude-4"]);

    // Then
    expect(shown).toContain("PROPOSTA");
    expect(text()).toContain("Não pode");
  });

  it("dado fixtures com UUID, e-mail completo e tokens plantados, quando roda todos os comandos, então nenhuma saída nem arquivo contém esses valores", async () => {
    // Given / When
    await run([...discoverArgs(), "--save"]);
    await run([...discoverArgs(), "--json"]);
    await run(["accounts", "list"]);
    await run(["accounts", "list", "--json"]);
    await run(["status", "--live"]);
    await run(["status", "--live", "--json"]);
    await run(["choose", join(box.userHome, "work", "x")]);
    await run(["choose", join(box.userHome, "work", "x"), "--json"]);
    await run(["reserve", "claude-1", "--reason", "teste"]);
    await run(["policy", "show", "--json"]);
    await run(["status", "--live"], new FakeRunner(null));

    // Then
    const everything = [text(), errors.join("\n")];
    for (const file of await allFiles(box.home)) everything.push(await readFile(file, "utf8"));
    const haystack = everything.join("\n");
    expect(haystack.length).toBeGreaterThan(500);
    for (const planted of PLANTED_VALUES) expect(haystack).not.toContain(planted);
  });
});
