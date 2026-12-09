import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { AutoStateStore, nextHarvestState } from "../src/auto/auto-state.js";
import { formatSimulation, type Simulation } from "../src/auto/simulate.js";
import {
  DestinationTier,
  type DestinationView,
  type HarvestState,
  UnattendedAction,
  type UnattendedDecision,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import { SWAP_MAX_ATTEMPTS, SWAP_RETRY_DELAY_MS } from "../src/auto/unattended-run.js";
import {
  HISTORY_MAX_SAMPLES_PER_ACCOUNT,
  HISTORY_RETENTION_MS,
  UsageHistoryStore,
} from "../src/auto/usage-history.js";
import type { UsageSample } from "../src/core/types.js";
import { UsageCache } from "../src/meter/usage-cache.js";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { type Lab, listFiles } from "./swap-helpers.js";

const NOW = new Date("2026-12-09T12:00:00.000Z");
const MINUTE_MS = 60_000;

function sampleAt(accountId: string, minutesAgo: number, five = 10): UsageSample {
  return {
    accountId,
    measuredAt: new Date(NOW.getTime() - minutesAgo * MINUTE_MS).toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: "2026-12-09T15:00:00.000Z",
    weeklyPercent: 20,
    weeklyResetsAt: "2026-12-13T00:00:00.000Z",
    blocked: false,
  };
}

const temporaryDirs: string[] = [];
afterEach(async () => {
  while (temporaryDirs.length > 0) {
    const dir = temporaryDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function historyFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cca-history-"));
  temporaryDirs.push(dir);
  return join(dir, "home", "usage-history.json");
}

describe("histórico curto de medições", () => {
  it("dado um arquivo ausente, quando carrega, então devolve vazio", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    // When
    const loaded = await store.load();
    // Then
    expect(loaded.size).toBe(0);
  });

  it("dadas medições novas, quando grava, então devolve da mais antiga para a mais nova e o arquivo é 0600", async () => {
    // Given
    const file = await historyFile();
    const store = new UsageHistoryStore(file);
    // When
    await store.record([sampleAt("a", 5, 30), sampleAt("a", 20, 10), sampleAt("b", 3)], NOW);
    // Then
    const loaded = await store.load();
    expect(loaded.get("a")?.map((sample) => sample.fiveHourPercent)).toEqual([10, 30]);
    expect(loaded.get("b")).toHaveLength(1);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
  });

  it("dada a mesma conta e o mesmo horário medido duas vezes, quando grava, então guarda uma só", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    await store.record([sampleAt("a", 5)], NOW);
    // When
    await store.record([sampleAt("a", 5), sampleAt("a", 2)], NOW);
    // Then
    expect((await store.load()).get("a")).toHaveLength(2);
  });

  it("dados pontos de mais de 6 h, quando grava, então poda os velhos e as contas que ficam vazias", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    const staleMinutes = HISTORY_RETENTION_MS / MINUTE_MS + 1;
    await store.record(
      [sampleAt("a", staleMinutes), sampleAt("b", staleMinutes)],
      new Date(NOW.getTime() - 3_600_000),
    );
    // When
    await store.record([sampleAt("a", 1)], NOW);
    // Then
    const loaded = await store.load();
    expect(loaded.get("a")).toHaveLength(1);
    expect(loaded.has("b")).toBe(false);
  });

  it("dadas mais de 100 medições de uma conta, quando grava, então fica com as 100 mais novas", async () => {
    // Given
    const store = new UsageHistoryStore(await historyFile());
    const many = Array.from({ length: HISTORY_MAX_SAMPLES_PER_ACCOUNT + 20 }, (_, index) =>
      sampleAt("a", 200 - index),
    );
    // When
    await store.record(many, NOW);
    // Then
    const kept = (await store.load()).get("a") ?? [];
    expect(kept).toHaveLength(HISTORY_MAX_SAMPLES_PER_ACCOUNT);
    expect(kept[kept.length - 1]?.measuredAt).toBe(
      sampleAt("a", 200 - (HISTORY_MAX_SAMPLES_PER_ACCOUNT + 19)).measuredAt,
    );
  });

  it("dado um arquivo corrompido, quando carrega e grava, então trata como vazio e não lança", async () => {
    // Given
    const file = await historyFile();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, "{isto não é json");
    const store = new UsageHistoryStore(file);
    // When
    const loaded = await store.load();
    await store.record([sampleAt("a", 1)], NOW);
    // Then
    expect(loaded.size).toBe(0);
    expect((await store.load()).get("a")).toHaveLength(1);
  });
});

function rankingEntry(accountId: string, slackExpiresAt: Date | null): DestinationView {
  return {
    accountId,
    class: "work",
    worst: { percent: 40, window: WorstWindow.Week },
    slackPercent: 60,
    slackExpiresAt,
    tier: DestinationTier.Harvest,
  };
}

function decisionOf(patch: Partial<UnattendedDecision>): UnattendedDecision {
  return {
    action: UnattendedAction.Swap,
    reason: UnattendedReason.ExitThreshold,
    from: "a",
    to: "b",
    fromWorst: null,
    toWorst: null,
    message: "",
    excluded: [],
    comebackAt: null,
    comebackAccountId: null,
    situationKey: null,
    waitingAccountIds: [],
    plan: null,
    ranking: [],
    ...patch,
  };
}

const WEEK_RESET = new Date("2026-12-12T00:00:00.000Z");
const RUNNING_HARVEST: HarvestState = {
  harvestedAccountId: "b",
  returnToAccountId: "a",
  weekResetsAt: WEEK_RESET.toISOString(),
};

describe("estado da colheita", () => {
  it("dada a troca por colheita concluída, quando calcula o estado, então registra colhida, origem e reset da semana", () => {
    // Given
    const decision = decisionOf({
      reason: UnattendedReason.HarvestExpiring,
      ranking: [rankingEntry("c", null), rankingEntry("b", WEEK_RESET)],
    });
    // When
    const next = nextHarvestState(null, decision, SwapOutcome.Committed, "b");
    // Then
    expect(next).toEqual(RUNNING_HARVEST);
  });

  it("dada a troca por colheita sem a entrada do destino no ranking ou sem expiração, quando calcula, então não abre colheita", () => {
    // Given
    const withoutEntry = decisionOf({ reason: UnattendedReason.HarvestExpiring, ranking: [] });
    const withoutExpiry = decisionOf({
      reason: UnattendedReason.HarvestExpiring,
      ranking: [rankingEntry("b", null)],
    });
    // When
    const first = nextHarvestState(null, withoutEntry, SwapOutcome.Committed, "b");
    const second = nextHarvestState(null, withoutExpiry, SwapOutcome.Committed, "b");
    // Then
    expect(first).toBeNull();
    expect(second).toBeNull();
  });

  it("dada qualquer outra troca concluída, quando calcula, então encerra a colheita", () => {
    // Given
    const decision = decisionOf({ reason: UnattendedReason.HarvestReturn, to: "a", from: "b" });
    // When
    const next = nextHarvestState(RUNNING_HARVEST, decision, SwapOutcome.Committed, "a");
    // Then
    expect(next).toBeNull();
  });

  it("dada a rodada sem troca, quando a colhida ainda é a ativa, então mantém; quando não é, então encerra", () => {
    // Given
    const keep = decisionOf({
      action: UnattendedAction.Keep,
      reason: UnattendedReason.StayNearReset,
      to: null,
    });
    // When
    const kept = nextHarvestState(RUNNING_HARVEST, keep, null, "b");
    const dropped = nextHarvestState(RUNNING_HARVEST, keep, null, "c");
    const refused = nextHarvestState(RUNNING_HARVEST, decisionOf({}), SwapOutcome.Refused, "b");
    // Then
    expect(kept).toEqual(RUNNING_HARVEST);
    expect(dropped).toBeNull();
    expect(refused).toEqual(RUNNING_HARVEST);
  });

  it("dada a ausência de colheita, quando a rodada não troca, então segue sem colheita", () => {
    // Given
    const keep = decisionOf({ action: UnattendedAction.Keep, to: null });
    // When
    const next = nextHarvestState(null, keep, null, "a");
    // Then
    expect(next).toBeNull();
  });

  it("dado um auto-state.json antigo sem os campos novos, quando carrega, então colheita e recusa valem null", async () => {
    // Given
    const file = await historyFile();
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ version: 1, lastSwapAt: null, noCandidateKey: "x", failureKey: null }),
    );
    // When
    const state = await new AutoStateStore(file).load();
    // Then
    expect(state).toMatchObject({ noCandidateKey: "x", harvest: null, refusal: null });
  });
});

describe("rodada: histórico e colheita gravados pelo job", () => {
  it("dada a rodada com --apply, quando mede, então grava o histórico (0600); sem --apply não grava", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 10);
    // When
    await runCca(lab, commands, ["--unattended"]);
    const missing = await stat(lab.paths.usageHistoryFile).then(
      () => false,
      () => true,
    );
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(missing).toBe(true);
    const saved = JSON.parse(await readFile(lab.paths.usageHistoryFile, "utf8")) as {
      entries: Record<string, unknown[]>;
    };
    expect(Object.keys(saved.entries).sort()).toEqual(["a", "b"]);
    expect((await stat(lab.paths.usageHistoryFile)).mode & 0o777).toBe(0o600);
  });

  it("dada a colheita registrada de uma conta que já não é a ativa, quando a rodada não troca, então a colheita é encerrada", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 10);
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({
      ...(await store.load()),
      harvest: RUNNING_HARVEST,
    });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    expect((await store.load()).harvest).toBeNull();
  });
});

const RECENT_WRITE_AGE_MS = 5_000;
const OLD_WRITE_AGE_MS = 60_000;

/** Deixa o slot com escrita de `ageMs` atrás (relativa ao relógio do laboratório) e o Keychain fictício antigo. */
async function writeSlotAgo(lab: Lab, ageMs: number): Promise<void> {
  const at = new Date(lab.clock.now().getTime() - ageMs);
  await utimes(lab.slotJson, at, at);
  const old = new Date(lab.clock.now().getTime() - OLD_WRITE_AGE_MS);
  for (const file of await listFiles(lab.paths.labKeychainDir)) {
    await utimes(join(lab.paths.labKeychainDir, file), old, old);
  }
}

async function twoAccountsOverThreshold(): Promise<{ lab: Lab; commands: FakeCommands }> {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await seedUsage(lab, "a", 95);
  await seedUsage(lab, "b", 10);
  return { lab, commands };
}

const REFUSE_ALL = ["--apply", "--unattended"];

describe("rodada: troca recusada por escrita recente no slot", () => {
  it("dado o slot escrito há poucos segundos, quando a troca é recusada, então espera e troca na mesma rodada", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(waits).toEqual([SWAP_RETRY_DELAY_MS]);
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps.map((event) => event.action)).toEqual(["refused", "committed"]);
    expect(commands.messages).toHaveLength(1);
    expect(run.out.join("\n")).toContain("tentativa 1 de 4");
  });

  it("dado o slot escrito sem parar, quando todas as tentativas são recusadas, então não troca, não grava lastSwapAt nem avisa", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(waits).toEqual(Array.from({ length: SWAP_MAX_ATTEMPTS - 1 }, () => SWAP_RETRY_DELAY_MS));
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps).toHaveLength(SWAP_MAX_ATTEMPTS);
    expect(swaps.every((event) => event.action === "refused")).toBe(true);
    const state = await new AutoStateStore(lab.paths.autoStateFile).load();
    expect(state.lastSwapAt).toBeNull();
    expect(state.refusal).toEqual({ key: "a->b", rounds: 1, notified: false });
    expect(commands.messages).toEqual([]);
  });

  it("dadas rodadas seguidas totalmente recusadas, quando a segunda termina, então avisa uma vez e a terceira não avisa de novo", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const sleep = async (ms: number): Promise<void> => {
      lab.clock.advance(ms);
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
    };
    const round = async (): Promise<void> => {
      await writeSlotAgo(lab, RECENT_WRITE_AGE_MS);
      await runCca(lab, commands, REFUSE_ALL, { sleep });
      lab.clock.advance(300_000);
    };
    // When
    await round();
    const afterFirst = [...commands.messages];
    await round();
    const afterSecond = [...commands.messages];
    await round();
    // Then
    expect(afterFirst).toEqual([]);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0]).toContain("recusada por segurança em 2 rodadas seguidas");
    expect(afterSecond[0]).toContain("Sigo tentando a cada rodada");
    expect(afterSecond[0]).toContain("cca swap-log");
    expect(commands.messages).toHaveLength(1);
    expect((await new AutoStateStore(lab.paths.autoStateFile).load()).refusal).toEqual({
      key: "a->b",
      rounds: 3,
      notified: true,
    });
  });

  it("dada a recusa repetida registrada, quando a troca enfim acontece, então o registro de recusa é zerado", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({ ...(await store.load()), refusal: { key: "a->b", rounds: 2, notified: true } });
    await writeSlotAgo(lab, OLD_WRITE_AGE_MS);
    // When
    await runCca(lab, commands, REFUSE_ALL);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect((await store.load()).refusal).toBeNull();
  });

  it("dada a recusa registrada, quando a rodada seguinte não decide trocar, então o registro de recusa é zerado", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await seedUsage(lab, "a", 10);
    const store = new AutoStateStore(lab.paths.autoStateFile);
    await store.save({ ...(await store.load()), refusal: { key: "a->b", rounds: 1, notified: false } });
    // When
    await runCca(lab, commands, REFUSE_ALL);
    // Then
    expect((await store.load()).refusal).toBeNull();
    expect(await activeId(lab)).toBe("a");
  });

  it("dada a recusa que não é de escrita recente, quando a troca falha, então não repete na rodada", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("conta b ausente do estado");
    await store.save({
      ...state,
      accounts: { ...state.accounts, b: { ...entry, accountHash: "outra-identidade" } },
    });
    const waits: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      waits.push(ms);
      lab.clock.advance(ms);
    };
    // When
    const run = await runCca(lab, commands, REFUSE_ALL, { sleep });
    // Then
    expect(waits).toEqual([]);
    const swaps = (await readEvents(lab)).filter((event) => event.type === "auto.swap");
    expect(swaps.map((event) => event.action)).toEqual(["refused"]);
    expect(run.out.join("\n")).toContain("não concordam");
    expect(await activeId(lab)).toBe("a");
  });
});

/** Lista, com mtime e conteúdo, tudo o que há sob a pasta (para provar que nada mudou). */
async function snapshotTree(root: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  async function walk(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else {
        const info = await stat(full);
        result[full] = `${info.mtimeMs}:${(await readFile(full)).toString("base64")}`;
      }
    }
  }
  await walk(root);
  return result;
}

function cachedSample(lab: Lab, accountId: string, five: number, minutesAgo: number): UsageSample {
  const at = lab.clock.now().getTime();
  return {
    accountId,
    measuredAt: new Date(at - minutesAgo * MINUTE_MS).toISOString(),
    source: "fixture",
    fiveHourPercent: five,
    fiveHourResetsAt: new Date(at + 2 * 3_600_000).toISOString(),
    weeklyPercent: 30,
    weeklyResetsAt: new Date(at + 3 * 24 * 3_600_000).toISOString(),
    blocked: false,
  };
}

describe("cca auto simulate", () => {
  it("dado o estado de um cofre com a ativa acima do limiar, quando simula, então mostra a decisão e não muda nenhum arquivo", async () => {
    // Given
    const { lab, commands } = await twoAccountsOverThreshold();
    await new UsageCache(join(lab.paths.home, "usage-cache.json"), lab.clock).store([
      cachedSample(lab, "a", 95, 12),
      cachedSample(lab, "b", 10, 3),
    ]);
    const before = await snapshotTree(lab.root);
    const callsBefore = commands.calls.length;
    // When
    const text = await runCca(lab, commands, ["simulate"]);
    const json = await runCca(lab, commands, ["simulate", "--json"]);
    // Then
    const after = await snapshotTree(lab.root);
    expect(after).toEqual(before);
    expect(text.exitCode).toBe(0);
    const parsed = JSON.parse(json.out.join("\n")) as {
      version: number;
      simulated: boolean;
      decision: { message: string; from: string };
      measurements: { accountId: string; ageMinutes: number | null }[];
    };
    expect(parsed).toMatchObject({ version: 1, simulated: true, decision: { from: "a" } });
    expect(parsed.measurements).toEqual([
      expect.objectContaining({ accountId: "a", ageMinutes: 12 }),
      expect.objectContaining({ accountId: "b", ageMinutes: 3 }),
    ]);
    const lines = text.out.join("\n");
    expect(lines).toContain("Simulação: nada foi trocado.");
    expect(lines).toContain(parsed.decision.message);
    expect(lines).toContain("a 12 min");
    expect(
      commands.calls.slice(callsBefore).every((call) => call.command === "ps" || call.command === "lsof"),
    ).toBe(true);
    expect(commands.messages).toEqual([]);
    expect(await activeId(lab)).toBe("a");
  });

  it("dada uma decisão com plano, ranking e excluídas, quando formata, então mostra janela que prende, reset, folga e expiração", () => {
    // Given
    const simulation: Simulation = {
      version: 1,
      simulated: true,
      at: NOW.toISOString(),
      configFound: true,
      views: [],
      measurements: [
        { accountId: "a", measuredAt: NOW.toISOString(), ageMinutes: 125 },
        { accountId: "b", measuredAt: null, ageMinutes: null },
      ],
      decision: decisionOf({
        message: "A conta ativa (a) segue até perto do reset.",
        reason: UnattendedReason.StayNearReset,
        action: UnattendedAction.Keep,
        plan: {
          limitingWindow: WorstWindow.Week,
          resetAt: WEEK_RESET,
          nearReset: true,
          exitAtPercent: 98,
          projectedPercent: 93.4,
        },
        ranking: [rankingEntry("b", WEEK_RESET)],
        excluded: [{ accountId: "c", reason: "sem medição" }],
      }),
    };
    // When
    const text = formatSimulation(simulation, "UTC").join("\n");
    // Then
    expect(text).toContain("Ação: keep. Motivo: stay-near-reset.");
    expect(text).toContain("a janela que prende a ativa é semana; reseta em 12/12 00:00 (perto)");
    expect(text).toContain("Sai em 98%. Projeção: 93% no horizonte.");
    expect(text).toContain("1. b [work]: colheita");
    expect(text).toContain("folga 60%; expira em 12/12 00:00");
    expect(text).toContain("Fora: c. sem medição");
    expect(text).toContain("a 2 h 5 min; b sem medição");
  });
});

describe("cca auto enable: parâmetros da troca inteligente", () => {
  it("dadas as opções novas, quando liga, então grava cada valor no auto.json e o config os mostra", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    await enable(lab, commands, [
      "--near-reset-5h-min",
      "30",
      "--near-reset-week-h",
      "6",
      "--near-reset-ceiling",
      "97",
      "--min-candidate-slack",
      "8",
      "--projection-horizon-min",
      "12",
      "--projection-lookback-min",
      "20",
      "--harvest-week-h",
      "10",
      "--harvest-min-slack",
      "7",
    ]);
    const config = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    const shown = await runCca(lab, commands, ["config"]);
    const shownJson = await runCca(lab, commands, ["config", "--json"]);
    // Then
    expect(config).toMatchObject({
      nearResetFiveHourMinutes: 30,
      nearResetWeekHours: 6,
      nearResetCeilingPercent: 97,
      minCandidateSlackPercent: 8,
      projectionHorizonMinutes: 12,
      projectionLookbackMinutes: 20,
      harvestWeekHours: 10,
      harvestMinSlackPercent: 7,
    });
    const text = shown.out.join("\n");
    expect(text).toContain("até 30 min (padrão 45)");
    expect(text).toContain("semana em até 6 h (padrão 12)");
    expect(text).toContain("segue até 97% (padrão 98%)");
    expect(text).toContain("Folga mínima de uma conta destino: 8% (padrão 5%)");
    expect(text).toContain("horizonte de 12 min (padrão 10), histórico de 20 min (padrão 30)");
    expect(text).toContain("em até 10 h (padrão 12) com sobra de pelo menos 7% (padrão 5%)");
    expect(JSON.parse(shownJson.out.join("\n"))).toMatchObject({ harvestMinSlackPercent: 7 });
  });

  it("dado um valor atual, quando liga de novo sem a opção, então mantém o valor atual", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands, ["--harvest-week-h", "9"]);
    // When
    await enable(lab, commands, ["--min-candidate-slack", "6"]);
    // Then
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toMatchObject({
      harvestWeekHours: 9,
      minCandidateSlackPercent: 6,
    });
  });

  it("dado um valor fora da faixa ou que não é número, quando liga, então recusa com código 2 e não grava", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const above = await runCca(lab, commands, ["enable", "--near-reset-ceiling", "150"]);
    const negative = await runCca(lab, commands, ["enable", "--harvest-week-h", "-1"]);
    const text = await runCca(lab, commands, ["enable", "--min-candidate-slack", "muito"]);
    // Then
    expect(above.exitCode).toBe(2);
    expect(above.err.join("\n")).toContain("--near-reset-ceiling precisa ser um número entre 1 e 100");
    expect(negative.exitCode).toBe(2);
    expect(negative.err.join("\n")).toContain("--harvest-week-h precisa ser um número maior ou igual a 0");
    expect(text.exitCode).toBe(2);
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toBeNull();
  });
});
