// Shared support for the unattended auto-swap tests (lab, fake commands, CLI).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect } from "vitest";
import { CommandError, type CommandRunner } from "../src/auto/command-runner.js";
import { type AutoCliDeps, registerAutoCommands } from "../src/cli/auto-commands.js";
import type { AccountClass } from "../src/core/types.js";
import { RegistryStore } from "../src/registry/store.js";
import { SourceKind } from "../src/swap/constants.js";
import { accountHashOf } from "../src/swap/identity.js";
import { account, ForbiddenRunner } from "./integration-support.js";
import { createLab, fictionalAccount, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

/** Where the fake `wa` lives; the tests inject a lookup that finds it (the real PATH is never searched). */
export const WA_PATH = "/fake/bin/wa";
export const WORK_FOLDER = "/projects/work/app";

export interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

/** Fake external programs: ps, lsof, wa (status and notify) and launchctl. Nothing really runs. */
export class FakeCommands implements CommandRunner {
  readonly calls: Call[] = [];
  psOutput = "";
  lsofOutput = "";
  /** The notify call of `wa` fails (status keeps answering). */
  failWa = false;
  /** `wa status --json` answer. */
  waStatus = '{"state":"connected"}';
  failLaunchctl = false;
  /** `systemctl --user` does not answer (no systemd user manager, as on WSL without systemd). */
  failSystemctl = false;
  /** One `systemctl --user` verb (for example `enable`) is refused while the manager answers. */
  failSystemctlVerb: string | null = null;
  /** What `loginctl show-user ... --property=Linger --value` answers. */
  linger = "yes";
  /** A custom notification program (`my-notifier`) fails. */
  failCustom = false;

  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === "ps") return this.psOutput;
    if (command === "lsof") return this.lsofOutput;
    if (command === WA_PATH && args[0] === "--version") return "wa 1.0.0";
    if (command === WA_PATH && args[0] === "status") return this.waStatus;
    if (command === WA_PATH && args[0] === "notify" && args[1] === "--help")
      return "Usage: wa notify --source <label>";
    if (command === WA_PATH && this.failWa) throw new CommandError("failed", "");
    if (command === "my-notifier" && this.failCustom) throw new CommandError("failed", "");
    if (command === "launchctl" && this.failLaunchctl) throw new CommandError("failed", "");
    if (command === "systemctl" && this.failSystemctl) throw new CommandError("failed", "");
    if (command === "systemctl" && args[1] === this.failSystemctlVerb) throw new CommandError("failed", "");
    if (command === "loginctl") return `${this.linger}\n`;
    return "";
  }

  get messages(): string[] {
    return this.calls
      .filter((call) => call.command === WA_PATH && call.args[0] === "notify" && call.args[1] !== "--help")
      .map((call) => call.input ?? "");
  }

  openWorkSession(folder: string): void {
    this.psOutput = "  100 /usr/bin/zsh\n  200 /Applications/x/native-binary/claude\n";
    this.lsofOutput = `p200\nfcwd\nn${folder}\n`;
  }
}

export interface Spec {
  readonly id: string;
  readonly cls: AccountClass;
  readonly label?: string;
}

export interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

/** `a` (first in the list) starts active in the slot; the others are stored in the vault. */
export async function setup(specs: readonly Spec[]): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  const swapper = lab.swapper();
  const records = [];
  for (const [index, spec] of specs.entries()) {
    const fiction = lab.accounts[spec.id] ?? fictionalAccount(spec.id);
    lab.accounts[spec.id] = fiction;
    if (index === 0) {
      await lab.seedSlot(fiction, 1);
      await swapper.vault.import(spec.id, { kind: SourceKind.Slot }, null);
    } else {
      await swapper.vault.recordLogin(spec.id, fiction.credential(1), fiction.oauthAccount, null, false);
    }
    records.push(
      account(spec.id, {
        accountHash: accountHashOf(fiction.oauthAccount),
        class: spec.cls,
        label: spec.label ?? spec.id,
      }),
    );
  }
  await new RegistryStore(lab.paths.registryFile).save(records);
  return lab;
}

export async function seedUsage(
  lab: Lab,
  id: string,
  five: number,
  week: number | null = 0,
  resetEpoch = 1798588800,
  weekResetEpoch = 1798588800,
): Promise<void> {
  await mkdir(join(lab.paths.home, "meter-input"), { recursive: true });
  const lines = [
    `anthropic-ratelimit-unified-5h-utilization: ${(five / 100).toFixed(2)}`,
    `anthropic-ratelimit-unified-5h-reset: ${resetEpoch}`,
  ];
  if (week !== null) {
    lines.push(
      `anthropic-ratelimit-unified-7d-utilization: ${(week / 100).toFixed(2)}`,
      `anthropic-ratelimit-unified-7d-reset: ${weekResetEpoch}`,
    );
  }
  await writeFile(join(lab.paths.home, "meter-input", `${id}.txt`), `${lines.join("\n")}\n`);
}

export async function runCca(
  lab: Lab,
  commands: FakeCommands,
  args: string[],
  deps: Partial<AutoCliDeps> = {},
): Promise<Run> {
  return runCommand(lab, commands, ["auto", ...args], deps);
}

/** Runs a full command line (for example `["limit-hit", "--json"]`) against the auto command module. */
export async function runCommand(
  lab: Lab,
  commands: FakeCommands,
  argv: string[],
  deps: Partial<AutoCliDeps> = {},
): Promise<Run> {
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerAutoCommands(program, {
    platform: "macos",
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    meterRunner: new ForbiddenRunner(),
    cwd: lab.root,
    commandRunner: commands,
    resolveExecutable: async (name) => (name === "wa" ? WA_PATH : null),
    writeTerminal: null,
    // A wait only moves the fake clock: the scheduled burst and the swap retries must not really sleep.
    sleep: async (ms) => {
      lab.clock.advance(ms);
    },
    ...deps,
  });
  await program.parseAsync(argv, { from: "user" });
  return result;
}

export const UNATTENDED = ["--recent-window-ms", "0", "--apply", "--unattended"];

export async function enable(lab: Lab, commands: FakeCommands, extra: string[] = []): Promise<void> {
  const run = await runCca(lab, commands, ["enable", "--authorized-by", "test", ...extra]);
  expect(run.exitCode).toBe(0);
}

/** Enable and turn off the move to the first account to return, for scenarios that expect to wait. */
export async function enableWaiting(lab: Lab, commands: FakeCommands): Promise<void> {
  await enable(lab, commands);
  const config = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...config, moveToFirstReturn: false }));
}

export async function readEvents(lab: Lab): Promise<Record<string, unknown>[]> {
  const text = await readFile(lab.paths.eventsFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function activeId(lab: Lab): Promise<string | null> {
  return (await lab.swapper().loadState()).activeAccountId;
}

export const WORK_A_B_PERSONAL_C: readonly Spec[] = [
  { id: "a", cls: "work", label: "Work A (mail)" },
  { id: "b", cls: "work", label: "Work B" },
  { id: "c", cls: "personal", label: "Personal (Pro)" },
];
