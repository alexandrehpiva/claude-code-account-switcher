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
    if (this.output === null) throw new Error(`failure with ${PLANTED_VALUES[3]} in the text`);
    return this.output;
  }
}

const USAGE_OUTPUT = [
  "Current session: 40% used · resets Dec 7 at 6:00pm (UTC)",
  "Current week (all models): 20% used · resets Dec 12 at 9:30am (UTC)",
].join("\n");

async function allFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

describe("cli: registry, meter and policy commands", () => {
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
    await writeClaudeJson(box.folder("claude-3"), OAUTH_A); // same real account as claude-1
    await writeClaudeJson(box.folder("claude-2"), OAUTH_B);
    await writeClaudeJson(box.folder("claude-4"), OAUTH_C);
    await writeClaudeJson(box.folder("no-login"), null);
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
      timeZone: "UTC",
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
    box.folder("no-login"),
  ];
  const text = () => output.join("\n");

  it("given a folder with no login, when discover runs without --save, then it shows 'not logged in' and saves nothing", async () => {
    // When
    const code = await run(["discover", "--folder", box.folder("no-login")]);

    // Then
    expect(code).toBe(0);
    expect(text()).toContain("not logged in");
    expect(await allFiles(box.home)).toEqual([]);
  });

  it("given four folders and two of the same account, when discover --save runs, then it registers 4 and warns about the duplicate", async () => {
    // When
    const code = await run([...discoverArgs(), "--save"]);

    // Then
    expect(code).toBe(0);
    expect(text()).toContain("Warning: some folders hold the same real account");
    const registry = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    expect(registry.accounts.map((account: { id: string }) => account.id)).toEqual([
      "claude-1",
      "claude-2",
      "claude-3",
      "claude-4",
    ]);
    expect(registry.duplicateGroups[0].accountIds).toEqual(["claude-1", "claude-3"]);
  });

  it("given a registry, when status --live runs, then it groups duplicates, measures once per real account and shows headroom", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;
    const runner = new FakeRunner(USAGE_OUTPUT);

    // When
    const code = await run(["status", "--live"], runner);

    // Then
    expect(code).toBe(0);
    expect(runner.requests).toHaveLength(3); // claude-1 and claude-3 are the same real account
    expect(text()).toContain("Claude Code accounts: 4 (3 real accounts)");
    expect(text()).toContain("Headroom: 60%");
    expect(text()).toContain("claude-1, claude-3 are the same real account");
  });

  it("given status without --live, when there is no cache or file, then it never runs claude and says how to measure", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;
    const runner = new FakeRunner(USAGE_OUTPUT);

    // When
    const code = await run(["status"], runner);

    // Then
    expect(code).toBe(0);
    expect(runner.requests).toHaveLength(0);
    expect(text()).toContain("Usage not measured right now.");
    expect(text()).toContain("cca status --live");
  });

  it("given a source that fails, when status --live runs, then status exits with code 0 and marks not measured", async () => {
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

  it("given measured usage, when choose runs, then it picks the one with the most headroom and explains the exclusions", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    await mkdir(join(box.home, "meter-input"), { recursive: true });
    await writeFile(
      join(box.home, "meter-input", "claude-2.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.10\nanthropic-ratelimit-unified-5h-reset: 1798588800\nanthropic-ratelimit-unified-7d-utilization: 0.10\nanthropic-ratelimit-unified-7d-reset: 1798588800\n",
    );
    await writeFile(
      join(box.home, "meter-input", "claude-1.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.90\nanthropic-ratelimit-unified-5h-reset: 1798588800\nanthropic-ratelimit-unified-7d-utilization: 0.10\nanthropic-ratelimit-unified-7d-reset: 1798588800\n",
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
    expect(excluded["claude-4"]).toContain("Not allowed");
    expect(excluded["claude-3"]).toContain("same real account");
  });

  it("given a reservation, when background choice runs, then it skips the reserved account; after releasing, it comes back", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    await mkdir(join(box.home, "meter-input"), { recursive: true });
    await writeFile(
      join(box.home, "meter-input", "claude-2.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.10\nanthropic-ratelimit-unified-5h-reset: 1798588800\nanthropic-ratelimit-unified-7d-utilization: 0.10\nanthropic-ratelimit-unified-7d-reset: 1798588800\n",
    );
    await writeFile(
      join(box.home, "meter-input", "claude-4.txt"),
      "anthropic-ratelimit-unified-5h-utilization: 0.50\nanthropic-ratelimit-unified-5h-reset: 1798588800\n",
    );
    const folder = join(box.userHome, "hobby");

    // When
    expect(await run(["reserve", "claude-2", "--holder", "user", "--minutes", "30"])).toBe(0);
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

  it("given an unknown account, when it reserves, then an English error and exit code 1", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);

    // When
    const code = await run(["reserve", "does-not-exist"]);

    // Then
    expect(code).toBe(1);
    expect(errors.join("")).toContain('Unknown account "does-not-exist"');
  });

  it("given a proposed policy, when policy show and check run, then it says it is a proposal and decides per folder", async () => {
    // Given
    await run([...discoverArgs(), "--save"]);
    output.length = 0;

    // When
    await run(["policy", "show"]);
    const shown = text();
    output.length = 0;
    await run(["policy", "check", join(box.userHome, "work", "x"), "claude-4"]);

    // Then
    expect(shown).toContain("PROPOSED");
    expect(text()).toContain("Not allowed");
  });

  it("given fixtures with a UUID, a full email and planted tokens, when all commands run, then no output or file contains those values", async () => {
    // Given / When
    await run([...discoverArgs(), "--save"]);
    await run([...discoverArgs(), "--json"]);
    await run(["accounts", "list"]);
    await run(["accounts", "list", "--json"]);
    await run(["status", "--live"]);
    await run(["status", "--live", "--json"]);
    await run(["choose", join(box.userHome, "work", "x")]);
    await run(["choose", join(box.userHome, "work", "x"), "--json"]);
    await run(["reserve", "claude-1", "--reason", "test"]);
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
