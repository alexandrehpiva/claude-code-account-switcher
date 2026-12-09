import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { registerRegistryCommands } from "../src/cli/registry-commands.js";
import type { AccountRecord, ClockPort } from "../src/core/types.js";
import type { ProcessRequest, ProcessRunner } from "../src/meter/usage-source.js";
import { RegistryStore } from "../src/registry/store.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState, SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import { makeAccount, type Sandbox } from "./registry-support.js";

/** Runner que derruba o teste se for usado: prova que nada roda `claude` sem `--live`/medição pedida. */
export class ForbiddenRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];
  async run(request: ProcessRequest): Promise<string> {
    this.requests.push(request);
    throw new Error("processo não deveria rodar");
  }
}

export function account(id: string, overrides: Partial<AccountRecord> = {}): AccountRecord {
  return makeAccount({
    id,
    configDir: null,
    accountHash: hashFor(id),
    orgName: `Org ${id}`,
    emailMasked: `${id[0] ?? "x"}***@example.invalid`,
    ...overrides,
  });
}

/** 6 hex estável por id, só para os testes (a conta real do registro). */
export function hashFor(id: string): string {
  let value = 0;
  for (const character of id) value = (value * 31 + character.charCodeAt(0)) % 0xffffff;
  return value.toString(16).padStart(6, "0");
}

export async function seedRegistry(box: Sandbox, accounts: readonly AccountRecord[]): Promise<void> {
  await new RegistryStore(box.paths.registryFile).save(accounts);
}

export interface SeedVaultEntry {
  readonly state: "parked" | "active";
  readonly obsolete?: boolean;
}

/** Grava o `swap-state.json` como a troca grava (sem segredo). */
export async function seedSwapState(
  box: Sandbox,
  active: string | null,
  entries: Record<string, SeedVaultEntry>,
): Promise<SwapState> {
  const base = emptyState();
  const state: SwapState = {
    ...base,
    activeAccountId: active,
    accounts: Object.fromEntries(
      Object.entries(entries).map(([id, entry]) => [
        id,
        {
          state: entry.state === "active" ? VaultState.Active : VaultState.Parked,
          accountHash: hashFor(id),
          vaultObsolete: entry.obsolete ?? entry.state === "active",
          label: null,
          source: SourceKind.Login,
          sourceFolder: null,
          updatedAt: "2026-12-07T12:00:00.000Z",
        },
      ]),
    ),
  };
  await new SwapStateStore(swapStatePath(box.paths)).save(state);
  return state;
}

/** Medição por cabeçalhos de limite em arquivo (fonte de arquivo do medidor): 5 h em `fivePercent` %. */
export async function seedUsage(
  box: Sandbox,
  id: string,
  fivePercent: number,
  weeklyPercent?: number,
): Promise<void> {
  await mkdir(join(box.home, "meter-input"), { recursive: true });
  const lines = [
    `anthropic-ratelimit-unified-5h-utilization: ${(fivePercent / 100).toFixed(2)}`,
    "anthropic-ratelimit-unified-5h-reset: 1798588800",
  ];
  if (weeklyPercent !== undefined) {
    lines.push(
      `anthropic-ratelimit-unified-7d-utilization: ${(weeklyPercent / 100).toFixed(2)}`,
      "anthropic-ratelimit-unified-7d-reset: 1798588800",
    );
  }
  await writeFile(join(box.home, "meter-input", `${id}.txt`), `${lines.join("\n")}\n`);
}

export interface RegistryRun {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export async function runRegistry(
  box: Sandbox,
  clock: ClockPort,
  args: string[],
  runner: ProcessRunner = new ForbiddenRunner(),
): Promise<RegistryRun> {
  const out: string[] = [];
  const err: string[] = [];
  const program = new Command("cca");
  program.exitOverride();
  program.configureOutput({ writeOut: (text) => out.push(text), writeErr: (text) => err.push(text) });
  registerRegistryCommands(program, {
    paths: box.paths,
    clock,
    runner,
    write: (text) => out.push(text),
    claudeCommand: "claude",
    timeZone: "America/Sao_Paulo",
    limitGuardDir: join(box.userHome, ".claude", "limit-guard"),
  });
  let code = 0;
  try {
    await program.parseAsync(["node", "cca", ...args]);
  } catch (error) {
    code =
      typeof error === "object" && error !== null && "exitCode" in error
        ? Number((error as { exitCode: number }).exitCode)
        : 99;
  }
  return { code, out: out.join("\n"), err: err.join("\n") };
}
