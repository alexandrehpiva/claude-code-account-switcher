import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { type AutoCliDeps, registerAutoCommands } from "../src/cli/auto-commands.js";
import type { AccountRecord, KeychainPort, Reservation, UsageSample } from "../src/core/types.js";
import {
  AutoAction,
  AutoReason,
  DEFAULT_SWITCH_THRESHOLD_PERCENT,
  decideAuto,
} from "../src/integration/auto-decision.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { RegistryStore } from "../src/registry/store.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { accountHashOf } from "../src/swap/identity.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { account, ForbiddenRunner, hashFor } from "./integration-support.js";
import { FakeClock, NOW } from "./registry-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

const FUTURE = "2026-12-07T20:00:00.000Z";

function sample(
  accountId: string,
  fivePercent: number | null,
  extra: Partial<UsageSample> = {},
): UsageSample {
  return {
    accountId,
    measuredAt: NOW.toISOString(),
    source: "fixture",
    fiveHourPercent: fivePercent,
    fiveHourResetsAt: fivePercent === null ? null : FUTURE,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
    ...extra,
  };
}

function stateOf(active: string | null, ids: Record<string, "parked" | "active">): SwapState {
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: Object.fromEntries(
      Object.entries(ids).map(([id, state]) => [
        id,
        {
          state: state === "active" ? VaultState.Active : VaultState.Parked,
          accountHash: hashFor(id),
          vaultObsolete: state === "active",
          label: null,
          source: SourceKind.Login,
          sourceFolder: null,
          updatedAt: "2026-12-07T12:00:00.000Z",
        },
      ]),
    ),
  };
}

interface Scenario {
  accounts?: AccountRecord[];
  active?: string | null;
  vault?: Record<string, "parked" | "active">;
  usage: UsageSample[];
  reservations?: Reservation[];
  folder?: string;
  threshold?: number;
  holder?: string;
}

function decide(scenario: Scenario) {
  const accounts = scenario.accounts ?? [account("a"), account("b"), account("c")];
  const active = scenario.active === undefined ? "a" : scenario.active;
  const vault = scenario.vault ?? { a: "active", b: "parked", c: "parked" };
  return decideAuto({
    folder: scenario.folder ?? "/projetos/livre",
    thresholdPercent: scenario.threshold ?? DEFAULT_SWITCH_THRESHOLD_PERCENT,
    views: buildAccountViews(accounts, stateOf(active, vault)),
    activeAccountId: active,
    usage: new Map(scenario.usage.map((entry) => [entry.accountId, entry])),
    policy: PROPOSED_POLICY,
    reservations: scenario.reservations ?? [],
    clock: new FakeClock(NOW),
    userHome: "/home/fake",
    ...(scenario.holder === undefined ? {} : { holder: scenario.holder }),
  });
}

describe("decisão do cca auto", () => {
  it("dado A em 50% na janela de 5 h, quando decide, então mantém", () => {
    // When
    const decision = decide({ usage: [sample("a", 50), sample("b", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.ActiveWithinLimit);
  });

  it("dado A em exatamente 90% com o reset longe, quando decide, então propõe trocar (o limiar vale com >=)", () => {
    // When
    const decision = decide({ usage: [sample("a", 90), sample("b", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.to).toBe("b");
    expect(decision.message).toContain("saio em 90%");
  });

  it("dado A em 95% na 5 h com o reset em 20 min, quando decide, então segue nela até perto do limite", () => {
    // When
    const decision = decide({
      usage: [sample("a", 95, { fiveHourResetsAt: "2026-12-07T15:20:00.000Z" }), sample("b", 10)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.StayNearReset);
    expect(decision.message).toContain("reset da janela de 5 h em 20 min");
    expect(decision.message).toContain("sigo nela até 98%");
  });

  it("dado A a 92% na semana (5 h em 10%) com o reset longe, quando decide, então a semana também faz sair", () => {
    // When
    const decision = decide({
      usage: [
        sample("a", 10, { weeklyPercent: 92, weeklyResetsAt: "2026-12-12T15:00:00.000Z" }),
        sample("b", 10),
      ],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.message).toContain("reset da semana longe");
  });

  it("dado duas candidatas com a mesma folga e resets diferentes, quando decide, então vai para a que expira antes", () => {
    // When
    const decision = decide({
      usage: [
        sample("a", 95),
        sample("b", 20, { fiveHourResetsAt: "2026-12-07T21:00:00.000Z" }),
        sample("c", 20, { fiveHourResetsAt: "2026-12-07T18:00:00.000Z" }),
      ],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("dado A em 95% e B com folga, quando decide, então propõe trocar para B (a de maior folga)", () => {
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 30), sample("c", 10)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.from).toBe("a");
    expect(decision.to).toBe("c");
  });

  it("dado A bloqueada (mesmo abaixo do limiar) e B com folga, quando decide, então propõe trocar", () => {
    // When
    const decision = decide({
      usage: [sample("a", 40, { blocked: true }), sample("b", 20)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveBlocked);
    expect(decision.to).toBe("b");
  });

  it("dado A acima do limiar e B mais leve ainda que acima do limiar, quando decide, então troca para B", () => {
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 92), sample("c", 97)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.reason).toBe(AutoReason.ActiveOverThreshold);
    expect(decision.to).toBe("b");
  });

  it("dado A acima do limiar e as guardadas ainda mais cheias, quando decide, então segue em A até o limite", () => {
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 97), sample("c", 98)] });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.message).toContain("até o limite");
  });

  it("dado candidata sem medição, quando A passa do limiar, então ela não conta como folga", () => {
    // When
    const decision = decide({ usage: [sample("a", 95)] });
    // Then
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.to).toBeNull();
  });

  it("dado limiar configurado em 50, quando A está em 60% e B em 20%, então troca", () => {
    // When
    const decision = decide({ threshold: 50, usage: [sample("a", 60), sample("b", 20)] });
    // Then
    expect(decision.action).toBe(AutoAction.Swap);
    expect(decision.thresholdPercent).toBe(50);
  });

  it("dado pasta de trabalho e candidata pessoal, quando A passa do limiar, então a política corta a candidata", () => {
    // Given
    const accounts = [account("a"), account("b", { class: "personal" })];
    // When
    const decision = decide({
      accounts,
      vault: { a: "active", b: "parked" },
      folder: "/home/x/work/app",
      usage: [sample("a", 99), sample("b", 5)],
    });
    // Then
    expect(decision.reason).toBe(AutoReason.NoCandidate);
    expect(decision.excluded.find((entry) => entry.accountId === "b")?.reason).toContain("Não pode");
  });

  it("dado candidata bloqueada, quando A passa do limiar, então ela não é escolhida", () => {
    // When
    const decision = decide({
      usage: [sample("a", 95), sample("b", 10, { blocked: true }), sample("c", 40)],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("dado candidata reservada por outro titular, quando A passa do limiar, então ela é pulada", () => {
    // Given
    const reservation: Reservation = {
      accountId: "b",
      holder: "assistant",
      reason: "turno",
      expiresAt: "2026-12-07T16:00:00.000Z",
    };
    // When
    const decision = decide({
      usage: [sample("a", 95), sample("b", 5), sample("c", 40)],
      reservations: [reservation],
    });
    // Then
    expect(decision.to).toBe("c");
  });

  it("dado A reservada por outro titular e acima do limiar, quando decide, então mantém para não tirar a conta dele", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "assistant",
      reason: "turno",
      expiresAt: "2026-12-07T16:00:00.000Z",
    };
    // When
    const decision = decide({ usage: [sample("a", 95), sample("b", 5)], reservations: [reservation] });
    // Then
    expect(decision.reason).toBe(AutoReason.ActiveReserved);
    expect(decision.action).toBe(AutoAction.Keep);
  });

  it("dado A não medida, quando decide, então mantém sem trocar às cegas", () => {
    expect(decide({ usage: [sample("b", 5)] }).reason).toBe(AutoReason.ActiveNotMeasured);
  });

  it("dado o cofre sem conta ativa, quando decide, então fica indeciso e explica o passo", () => {
    // When
    const decision = decide({ active: null, usage: [sample("b", 5)] });
    // Then
    expect(decision.action).toBe(AutoAction.Undecided);
    expect(decision.message).toContain("cca vault import");
  });

  it("dado B que é a mesma conta real de A, quando A passa do limiar, então B não é candidata", () => {
    // Given
    const accounts = [account("a", { accountHash: "abcdef" }), account("b", { accountHash: "abcdef" })];
    // When
    const decision = decide({
      accounts,
      vault: { a: "active", b: "parked" },
      usage: [sample("a", 95), sample("b", 1)],
    });
    // Then
    expect(decision.to).toBeNull();
  });

  it("dado reset da janela já passado, quando a amostra é velha, então vale zero e mantém", () => {
    // When
    const decision = decide({
      usage: [sample("a", 99, { fiveHourResetsAt: "2026-12-07T14:00:00.000Z" }), sample("b", 5)],
    });
    // Then
    expect(decision.action).toBe(AutoAction.Keep);
  });
});

// ---------------------------------------------------------------------------------------------------------------

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

async function labWithAAndB(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  const a = lab.accounts.a;
  const b = lab.accounts.b;
  if (a === undefined || b === undefined) throw new Error("fixture");
  await lab.seedSlot(a, 1);
  const swapper = lab.swapper();
  await swapper.vault.import("a", { kind: SourceKind.Slot }, null);
  await swapper.vault.recordLogin("b", b.credential(1), b.oauthAccount, null, false);
  await new RegistryStore(lab.paths.registryFile).save([
    account("a", { accountHash: accountHashOf(a.oauthAccount) }),
    account("b", { accountHash: accountHashOf(b.oauthAccount) }),
  ]);
  return lab;
}

async function seedUsage(lab: Lab, id: string, percent: number): Promise<void> {
  await mkdir(join(lab.paths.home, "meter-input"), { recursive: true });
  await writeFile(
    join(lab.paths.home, "meter-input", `${id}.txt`),
    `anthropic-ratelimit-unified-5h-utilization: ${(percent / 100).toFixed(2)}\nanthropic-ratelimit-unified-5h-reset: 1798588800\n`,
  );
}

async function runAuto(lab: Lab, args: string[], deps: Partial<AutoCliDeps> = {}): Promise<Run> {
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
    ...deps,
  });
  await program.parseAsync(["auto", "--recent-window-ms", "0", ...args], { from: "user" });
  return result;
}

async function readEvents(lab: Lab): Promise<Record<string, unknown>[]> {
  try {
    const text = await readFile(lab.paths.eventsFile, "utf8");
    return text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

describe("cca auto na CLI (laboratório)", () => {
  it("dado A em 95% e B em 20%, quando roda sem --apply, então mostra o plano, não troca nada e grava um evento", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 20);
    const slotBefore = await lab.readSlotCredential();
    // When
    const run = await runAuto(lab, []);
    // Then
    const text = run.out.join("\n");
    expect(text).toContain("Proponho trocar o slot para b");
    expect(text).toContain("gravar no slot a credencial da conta de entrada (b)");
    expect(text).toContain("Nada foi trocado");
    expect(await lab.readSlotCredential()).toBe(slotBefore);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
    const events = await readEvents(lab);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      version: 1,
      type: "auto.decision",
      action: "swap",
      reason: "active-over-threshold",
      from: "a",
      to: "b",
      applied: false,
      thresholdPercent: 90,
      fiveHourPercent: 95,
    });
    expect((await stat(lab.paths.eventsFile)).mode & 0o777).toBe(0o600);
  });

  it("dado A em 40%, quando roda, então mantém e o evento registra keep", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 40);
    await seedUsage(lab, "b", 20);
    // When
    const run = await runAuto(lab, ["--json"]);
    // Then
    const json = JSON.parse(run.out.join("\n"));
    expect(json.decision.action).toBe("keep");
    expect(json.applied).toBe(false);
    expect((await readEvents(lab))[0]).toMatchObject({ action: "keep", reason: "active-within-limit" });
  });

  it("dado --apply em laboratório, quando A passa do limiar, então troca para B, o slot muda e há dois eventos", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const b = lab.accounts.b;
    // When
    const run = await runAuto(lab, ["--apply"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(b?.credential(1));
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    const events = await readEvents(lab);
    expect(events.map((event) => event.type)).toEqual(["auto.decision", "auto.swap"]);
    expect(events[1]).toMatchObject({ action: "committed", applied: true, from: "a", to: "b" });
    expect(typeof events[1]?.journalId).toBe("string");
  });

  it("dado --limiar acima do uso, quando passa --threshold 99, então mantém mesmo com A em 95%", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runAuto(lab, ["--threshold", "99", "--apply"]);
    // Then
    expect(run.out.join("\n")).toContain("abaixo do limiar de 99%");
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("dado limiar inválido, quando roda, então recusa com código 2 sem gravar evento", async () => {
    // Given
    const lab = await labWithAAndB();
    // When
    const run = await runAuto(lab, ["--threshold", "150"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await readEvents(lab)).toEqual([]);
  });

  it("dado o slot real (backend não é arquivo), quando roda --apply sem --live, então recusa, o slot não muda e o evento marca not-authorized", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const before = await lab.readSlotCredential();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    // When
    const run = await runAuto(lab, ["--apply"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("--live");
    expect(await lab.readSlotCredential()).toBe(before);
    const events = await readEvents(lab);
    expect(events[1]).toMatchObject({ type: "auto.swap", action: "not-authorized" });
  });

  it("dado o slot real com --live e confirmação digitada, quando roda --apply, então só então troca (no cofre de laboratório injetado)", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const asked: string[] = [];
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => true,
      ask: async (question) => {
        asked.push(question);
        return "confirmo";
      },
    };
    // When
    const run = await runAuto(lab, ["--apply", "--live"], real);
    // Then
    expect(asked).toHaveLength(1);
    expect(run.exitCode).toBe(0);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
  });

  it("dado o slot real com --live mas sem terminal interativo, quando roda --apply, então recusa", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => false,
    };
    // When
    const run = await runAuto(lab, ["--apply", "--live"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
  });

  it("dado o `auto` sem --apply no slot real, quando só decide, então não pede --live nem confirmação (não troca nada)", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    // When
    const run = await runAuto(lab, [], real);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("Proponho trocar");
  });

  it("dado a decisão e a troca feitas, quando varre eventos, saída e pasta de estado, então nenhum segredo fictício aparece", async () => {
    // Given
    const lab = await labWithAAndB();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runAuto(lab, ["--apply"]);
    // Then
    const events = await readFile(lab.paths.eventsFile, "utf8");
    const everything = [events, ...run.out, ...run.err].join("\n");
    for (const id of ["a", "b"]) {
      for (const secret of lab.accounts[id]?.secrets(1) ?? []) {
        expect(everything).not.toContain(secret);
      }
    }
    expect(everything).not.toMatch(/FICT-/);
  });

  it("dado --measure, quando a conta guardada não tem pasta, então o claude -p /usage só roda para a conta que abre agora", async () => {
    // Given
    const lab = await labWithAAndB();
    const calls: { args: readonly string[] }[] = [];
    const meterRunner = {
      run: async (request: { args: readonly string[] }) => {
        calls.push(request);
        return "Current session: 40% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";
      },
    };
    // When
    await runAuto(lab, ["--measure"], { meterRunner, timeZone: "America/Sao_Paulo" });
    // Then
    expect(calls).toHaveLength(1);
  });
});

describe("janela de escrita recente da troca", () => {
  it("dado o padrão do motor, quando lê a constante, então são 10 segundos", async () => {
    // Given / When
    const { DEFAULT_RECENT_WRITE_WINDOW_MS } = await import("../src/swap/constants.js");
    // Then
    expect(DEFAULT_RECENT_WRITE_WINDOW_MS).toBe(10_000);
  });

  it("dado o slot escrito há 5 s e nenhuma janela informada, quando troca, então recusa pelo padrão de 10 s", async () => {
    // Given
    const lab = await labWithAAndB();
    const { utimes } = await import("node:fs/promises");
    const now = lab.clock.now().getTime();
    await utimes(lab.slotJson, new Date(now - 5_000), new Date(now - 5_000));
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      const old = new Date(now - 60_000);
      await utimes(join(lab.paths.labKeychainDir, file), old, old);
    }
    const keychain: KeychainPort = lab.keychain;
    const swapper = new HotSwapper({
      paths: lab.paths,
      keychain,
      keychainAccount: KEYCHAIN_ACCOUNT,
      clock: lab.clock,
    });
    // When
    const report = await swapper.swap("b");
    // Then
    expect(report.outcome).toBe("refused");
    expect(report.messages.join(" ")).toMatch(/escrita no slot há 5 s \(janela de 10 s\)/);
  });
});
