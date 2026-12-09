// Apoio comum dos testes da troca automática sem o dono (laboratório, comandos fictícios, CLI).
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

export const WA_NUMBER = "5500000000000";
export const WORK_FOLDER = "/projetos/work/app";

export interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
}

/** Programas externos fictícios: ps, lsof, wa e launchctl. Nada roda de verdade. */
export class FakeCommands implements CommandRunner {
  readonly calls: Call[] = [];
  psOutput = "";
  lsofOutput = "";
  failWa = false;
  failLaunchctl = false;

  async run(command: string, args: readonly string[], input?: string): Promise<string> {
    this.calls.push({ command, args, input });
    if (command === "ps") return this.psOutput;
    if (command === "lsof") return this.lsofOutput;
    if (command === "wa" && this.failWa) throw new CommandError("falhou", "");
    if (command === "launchctl" && this.failLaunchctl) throw new CommandError("falhou", "");
    return "";
  }

  get messages(): string[] {
    return this.calls.filter((call) => call.command === "wa").map((call) => call.input ?? "");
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

/** `a` (primeira da lista) começa ativa no slot; as demais ficam guardadas no cofre. */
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
  week?: number,
  resetEpoch = 1798588800,
): Promise<void> {
  await mkdir(join(lab.paths.home, "meter-input"), { recursive: true });
  const lines = [
    `anthropic-ratelimit-unified-5h-utilization: ${(five / 100).toFixed(2)}`,
    `anthropic-ratelimit-unified-5h-reset: ${resetEpoch}`,
  ];
  if (week !== undefined) {
    lines.push(
      `anthropic-ratelimit-unified-7d-utilization: ${(week / 100).toFixed(2)}`,
      "anthropic-ratelimit-unified-7d-reset: 1798588800",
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
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerAutoCommands(program, {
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
    ...deps,
  });
  await program.parseAsync(["auto", ...args], { from: "user" });
  return result;
}

export const UNATTENDED = ["--recent-window-ms", "0", "--apply", "--unattended"];

export async function enable(lab: Lab, commands: FakeCommands, extra: string[] = []): Promise<void> {
  const run = await runCca(lab, commands, [
    "enable",
    "--notify-to",
    WA_NUMBER,
    "--authorized-by",
    "teste",
    ...extra,
  ]);
  expect(run.exitCode).toBe(0);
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
  { id: "c", cls: "personal", label: "Pessoal (Pro)" },
];
