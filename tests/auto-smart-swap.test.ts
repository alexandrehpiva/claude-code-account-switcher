import { describe, expect, it } from "vitest";
import { type AutoConfig, autoConfigSchema } from "../src/auto/auto-config.js";
import { describeDuration } from "../src/auto/smart-swap.js";
import {
  DestinationTier,
  decideUnattended,
  type HarvestState,
  UnattendedAction,
  UnattendedReason,
  WorstWindow,
} from "../src/auto/unattended-decision.js";
import type { AccountClass, AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState, type SwapState } from "../src/swap/state-store.js";
import { account, hashFor } from "./integration-support.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const HOME = "/home/fake";
const WORK_FOLDER = "/home/fake/work/app";

interface Spec {
  readonly id: string;
  readonly cls?: AccountClass;
  /** false = não guardada no cofre. */
  readonly vaulted?: boolean;
}

interface Window {
  readonly five?: number | null;
  readonly fiveReset?: string | null;
  readonly week?: number | null;
  readonly weekReset?: string | null;
  readonly blocked?: boolean;
  readonly measuredAt?: string;
}

interface Scenario {
  readonly now: string;
  readonly active: string;
  readonly accounts: readonly Spec[];
  readonly usage: Readonly<Record<string, Window>>;
  readonly config?: Partial<AutoConfig>;
  readonly history?: Readonly<Record<string, readonly (Window & { measuredAt: string })[]>>;
  readonly harvest?: HarvestState | null;
  readonly lastSwapAt?: string | null;
  readonly folders?: readonly string[];
  readonly reservations?: readonly Reservation[];
}

function iso(now: string, deltaMs: number): string {
  return new Date(Date.parse(now) + deltaMs).toISOString();
}

function sampleOf(id: string, now: string, window: Window): UsageSample {
  return {
    accountId: id,
    measuredAt: window.measuredAt ?? now,
    source: "fixture",
    fiveHourPercent: window.five ?? null,
    fiveHourResetsAt: window.fiveReset ?? null,
    weeklyPercent: window.week ?? null,
    weeklyResetsAt: window.weekReset ?? null,
    blocked: window.blocked ?? false,
  };
}

function stateOf(active: string, parked: readonly string[]): SwapState {
  const entry = (id: string, state: typeof VaultState.Active | typeof VaultState.Parked) => ({
    state,
    accountHash: hashFor(id),
    vaultObsolete: false,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: {
      [active]: entry(active, VaultState.Active),
      ...Object.fromEntries(parked.map((id) => [id, entry(id, VaultState.Parked)])),
    },
  };
}

function decide(scenario: Scenario) {
  const records: AccountRecord[] = scenario.accounts.map((spec) =>
    account(spec.id, { class: spec.cls ?? "work" }),
  );
  const parked = scenario.accounts
    .filter((spec) => spec.id !== scenario.active && spec.vaulted !== false)
    .map((spec) => spec.id);
  const config = autoConfigSchema.parse({
    version: 1,
    enabled: true,
    unattended: true,
    authorizedBy: null,
    authorizedAt: null,
    preferClass: "work",
    ...scenario.config,
  });
  return decideUnattended({
    config,
    views: buildAccountViews(records, stateOf(scenario.active, parked)),
    activeAccountId: scenario.active,
    usage: new Map(
      Object.entries(scenario.usage).map(([id, window]) => [id, sampleOf(id, scenario.now, window)]),
    ),
    policy: PROPOSED_POLICY,
    reservations: scenario.reservations ?? [],
    now: new Date(scenario.now),
    userHome: HOME,
    folders: scenario.folders ?? [],
    foldersUnknown: false,
    lastSwapAt:
      scenario.lastSwapAt === undefined || scenario.lastSwapAt === null
        ? null
        : new Date(scenario.lastSwapAt),
    history: new Map(
      Object.entries(scenario.history ?? {}).map(([id, points]) => [
        id,
        points.map((point) => sampleOf(id, scenario.now, point)),
      ]),
    ),
    ...(scenario.harvest === undefined ? {} : { harvest: scenario.harvest }),
  });
}

const REAL_0631_NOW = "2026-12-09T09:30:21.000Z";
const REAL_0631_ACCOUNTS: readonly Spec[] = [
  { id: "personal", cls: "personal" },
  { id: "work-a" },
  { id: "work-b", vaulted: false },
  { id: "dev-a" },
];
function real0631(five: Window, extra: Partial<Scenario> = {}): Scenario {
  return {
    now: REAL_0631_NOW,
    active: "personal",
    accounts: REAL_0631_ACCOUNTS,
    usage: {
      personal: { ...five, week: 35, weekReset: "2026-12-15T00:00:00.000Z" },
      "work-a": {
        five: 2,
        fiveReset: "2026-12-09T14:30:00.000Z",
        week: 93,
        weekReset: "2026-12-13T00:00:00.000Z",
      },
      "dev-a": { five: 0, week: 100, weekReset: "2026-12-10T13:00:00.000Z" },
    },
    lastSwapAt: "2026-12-09T08:00:00.000Z",
    ...extra,
  };
}

const REAL_0631_HISTORY = [
  { five: 91, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:04:48.000Z" },
  { five: 94, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:09:57.000Z" },
  { five: 94, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:15:04.000Z" },
  { five: 96, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:20:10.000Z" },
  { five: 97, fiveReset: "2026-12-09T09:50:00.000Z", measuredAt: "2026-12-09T09:25:15.000Z" },
];

describe("troca inteligente: casos reais de 09/12", () => {
  it("dado a pessoal a 97% na 5 h com o reset longe e a work-a em 93% na semana, quando decide, então sai no limiar para a work-a e explica o reset longe", () => {
    // Given
    const scenario = real0631({ five: 97, fiveReset: "2026-12-09T12:10:00.000Z" });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-a");
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.FiveHour,
      nearReset: false,
      exitAtPercent: 90,
      projectedPercent: null,
    });
    expect(decision.message).toContain("reset da janela de 5 h longe (09/12 09:10): saio em 90%");
    expect(decision.message).toContain("Troco para work-a: folga de 7% que expira em 3 dias (12/12 21:00)");
    expect(decision.excluded.map((entry) => entry.accountId).sort()).toEqual(["dev-a", "work-b"]);
  });

  it("dado a mesma pessoal com o reset da 5 h a 20 min e o histórico real de subida, quando decide, então sai pela projeção antes de estourar", () => {
    // Given
    const scenario = real0631(
      { five: 97, fiveReset: "2026-12-09T09:50:00.000Z" },
      { history: { personal: REAL_0631_HISTORY } },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(decision.to).toBe("work-a");
    expect(decision.plan?.nearReset).toBe(true);
    expect(decision.plan?.exitAtPercent).toBe(98);
    expect(decision.plan?.projectedPercent).toBeGreaterThanOrEqual(100);
    expect(decision.message).toContain("no ritmo das últimas medições chega a");
    expect(decision.message).toContain("saio antes de estourar");
  });

  it("dado o mesmo estado sem histórico, quando decide, então segue na pessoal até perto do limite (StayNearReset)", () => {
    // Given
    const scenario = real0631({ five: 97, fiveReset: "2026-12-09T09:50:00.000Z" });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan?.projectedPercent).toBeNull();
    expect(decision.message).toContain("reset da janela de 5 h em 19 min (09/12 06:50): sigo nela até 98%");
  });
});

const REAL_0903_ACCOUNTS: readonly Spec[] = [
  { id: "work-a" },
  { id: "work-b" },
  { id: "personal", cls: "personal" },
  { id: "dev-a" },
];
function real0903(now: string, extra: Partial<Scenario> = {}): Scenario {
  return {
    now,
    active: "work-a",
    accounts: REAL_0903_ACCOUNTS,
    usage: {
      "work-a": {
        five: 16,
        fiveReset: "2026-12-09T14:30:00.000Z",
        week: 95,
        weekReset: "2026-12-13T00:00:00.000Z",
      },
      "work-b": { five: 0, week: 0, weekReset: "2026-12-16T12:00:00.000Z" },
      personal: {
        five: 100,
        fiveReset: "2026-12-09T12:10:00.000Z",
        week: 38,
        weekReset: "2026-12-15T00:00:00.000Z",
        blocked: true,
      },
      "dev-a": { five: 0, week: 100, weekReset: "2026-12-10T13:00:00.000Z" },
    },
    lastSwapAt: "2026-12-09T08:00:00.000Z",
    ...extra,
  };
}

describe("troca inteligente: o caso das 09:03:50", () => {
  it("dado a work-a a 95% na semana com o reset longe e a work-b livre, quando decide, então troca para a work-b no limiar", () => {
    // Given
    const scenario = real0903("2026-12-09T12:03:50.000Z");
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-b");
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: false });
    expect(decision.message).toContain("reset da semana longe (12/12 21:00): saio em 90%");
  });

  it("dado o mesmo estado às 12:10:30 (a 5 h da pessoal resetou) e a política aceitando a pessoal, quando decide, então vai para a pessoal, que expira antes da work-b", () => {
    // Given
    const scenario = real0903("2026-12-09T12:10:30.000Z");
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("personal");
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["personal", "work-b"]);
    expect(decision.ranking[0]?.slackExpiresAt?.toISOString()).toBe("2026-12-15T00:00:00.000Z");
  });

  it("dado o mesmo estado com sessão em pasta de trabalho que a política nega à pessoal, quando decide, então vai para a work-b", () => {
    // Given
    const scenario = real0903("2026-12-09T12:10:30.000Z", { folders: [WORK_FOLDER] });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("work-b");
    expect(decision.excluded.find((entry) => entry.accountId === "personal")?.reason).toContain("política");
  });
});

const SAT_NOW = "2026-12-12T18:00:00.000Z";
const SAT_ACCOUNTS: readonly Spec[] = [{ id: "work-b" }, { id: "work-a" }];
const WEEK_ENDS = "2026-12-13T00:00:00.000Z";
const HARVEST: HarvestState = {
  harvestedAccountId: "work-a",
  returnToAccountId: "work-b",
  weekResetsAt: WEEK_ENDS,
};

function saturday(extra: Partial<Scenario> = {}): Scenario {
  return {
    now: SAT_NOW,
    active: "work-b",
    accounts: SAT_ACCOUNTS,
    usage: {
      "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
    },
    lastSwapAt: "2026-12-12T10:00:00.000Z",
    ...extra,
  };
}

describe("troca inteligente: colheita da sobra que expira (sábado 21h)", () => {
  it("dado a ativa livre e outra conta com 6% de sobra na semana que reseta em 6 h, quando decide, então colhe a sobra", () => {
    // When
    const decision = decide(saturday());
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.HarvestExpiring);
    expect(decision.to).toBe("work-a");
    expect(decision.ranking[0]).toMatchObject({ accountId: "work-a", tier: DestinationTier.Harvest });
    expect(decision.ranking[0]?.slackExpiresAt?.toISOString()).toBe(WEEK_ENDS);
    expect(decision.message).toContain(
      "a conta work-a tem 6% de sobra na semana, que reseta em 6 h (12/12 21:00): vou gastar a sobra antes que expire e depois volto para work-b",
    );
  });

  it("dado a colheita em andamento e a work-a a 97% na semana com reset em 4 h, quando decide, então segue nela (StayNearReset)", () => {
    // Given
    const now = "2026-12-12T20:00:00.000Z";
    const scenario = saturday({
      now,
      active: "work-a",
      accounts: [{ id: "work-a" }, { id: "work-b" }],
      usage: {
        "work-a": { five: 10, fiveReset: "2026-12-12T23:00:00.000Z", week: 97, weekReset: WEEK_ENDS },
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      },
      harvest: HARVEST,
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: true });
  });

  it("dado a work-a a 98% na semana (a sobra acabou), quando decide, então sai para a work-b", () => {
    // Given
    const scenario = saturday({
      now: "2026-12-12T20:30:00.000Z",
      active: "work-a",
      usage: {
        "work-a": { five: 10, fiveReset: "2026-12-12T23:00:00.000Z", week: 98, weekReset: WEEK_ENDS },
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
      },
      harvest: HARVEST,
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.to).toBe("work-b");
  });

  const AFTER_RESET = {
    now: "2026-12-13T00:05:00.000Z",
    active: "work-a",
    usage: {
      "work-a": { five: 20, fiveReset: "2026-12-13T03:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
      "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
    },
    harvest: HARVEST,
  } as const;

  it("dado a semana da work-a resetada, quando decide, então volta para a work-b (HarvestReturn)", () => {
    // When
    const decision = decide(saturday({ ...AFTER_RESET, lastSwapAt: "2026-12-12T20:00:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.HarvestReturn);
    expect(decision.to).toBe("work-b");
  });

  it("dado o mesmo caso com a última troca há 10 min, quando decide, então espera o intervalo mínimo", () => {
    // When
    const decision = decide(saturday({ ...AFTER_RESET, lastSwapAt: "2026-12-12T23:55:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
  });

  it("dado a conta de origem sem servir (bloqueada) depois do reset, quando decide, então fica e segue a regra normal", () => {
    // Given
    const scenario = saturday({
      ...AFTER_RESET,
      lastSwapAt: "2026-12-12T20:00:00.000Z",
      usage: {
        "work-a": { five: 20, fiveReset: "2026-12-13T03:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
        "work-b": { five: 100, fiveReset: "2026-12-13T03:00:00.000Z", week: 3 },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.to).toBeNull();
    expect(decision.message).toContain("abaixo do limiar");
  });

  it("dado a work-a a 98% de folga de 2% (colhida e esgotada), quando a ativa livre decide, então não a colhe de novo", () => {
    // Given
    const scenario = saturday({
      usage: {
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
        "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 98, weekReset: WEEK_ENDS },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.excluded.find((entry) => entry.accountId === "work-a")?.reason).toContain("folga de 2%");
  });

  it("dado a work-a com a semana nova (1%, reset em 20/12), quando a ativa livre decide, então ela não é colheita", () => {
    // Given
    const scenario = saturday({
      now: "2026-12-13T00:10:00.000Z",
      usage: {
        "work-b": { five: 0, week: 3, weekReset: "2026-12-16T12:00:00.000Z" },
        "work-a": {
          five: 10,
          fiveReset: "2026-12-13T03:00:00.000Z",
          week: 1,
          weekReset: "2026-12-20T00:00:00.000Z",
        },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.ranking[0]?.tier).toBe(DestinationTier.BelowThreshold);
  });

  it("dado a ativa colhendo a própria semana (reseta em 5 h com 15% de sobra), quando outra tem colheita, então não colhe outra", () => {
    // Given
    const scenario = saturday({
      active: "work-b",
      usage: {
        "work-b": { five: 0, week: 85, weekReset: "2026-12-12T23:00:00.000Z" },
        "work-a": { five: 10, fiveReset: "2026-12-12T20:00:00.000Z", week: 94, weekReset: WEEK_ENDS },
      },
    });
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.ranking[0]?.tier).toBe(DestinationTier.Harvest);
  });

  it("dado a colheita possível e a última troca há 10 min, quando decide, então espera o intervalo mínimo e diz que dá para colher", () => {
    // When
    const decision = decide(saturday({ lastSwapAt: "2026-12-12T17:50:00.000Z" }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.MinInterval);
    expect(decision.message).toContain("Dá para colher: a conta work-a tem 6% de sobra na semana");
  });

  it("dado a colheita possível e a ativa reservada por outro titular, quando decide, então não tira a ativa", () => {
    // Given
    const reservation: Reservation = {
      accountId: "work-b",
      holder: "owner-session",
      reason: "",
      expiresAt: iso(SAT_NOW, HOUR),
    };
    // When
    const decision = decide(saturday({ reservations: [reservation] }));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });
});

const NOW = "2026-12-09T12:00:00.000Z";
const FAR = iso(NOW, 5 * DAY);
const OTHER_FAR = iso(NOW, 6 * DAY);

function pair(active: Window, other: Window, extra: Partial<Scenario> = {}): Scenario {
  return {
    now: NOW,
    active: "a",
    accounts: [{ id: "a" }, { id: "b" }],
    usage: { a: active, b: other },
    lastSwapAt: iso(NOW, -3 * HOUR),
    ...extra,
  };
}

describe("troca inteligente: bordas do plano de saída", () => {
  it("dado a 5 h em 95% resetando em 20 min e a semana em 92% com reset longe, quando decide, então sai no limiar (a semana prende)", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 20 * MIN), week: 92, weekReset: FAR },
      { five: 5, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.Week, nearReset: false });
  });

  it("dado a semana em 95% resetando em 2 h e a 5 h em 60%, quando decide, então segue (StayNearReset)", () => {
    // Given
    const scenario = pair(
      { five: 60, fiveReset: iso(NOW, 3 * HOUR), week: 95, weekReset: iso(NOW, 2 * HOUR) },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.Week,
      nearReset: true,
      exitAtPercent: 98,
    });
  });

  it("dado a 5 h em 95% resetando em 3 h e a semana em 96% resetando em 10 min, quando decide, então sai (a 5 h prende e está longe)", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 96, weekReset: iso(NOW, 10 * MIN) },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.plan).toMatchObject({ limitingWindow: WorstWindow.FiveHour, nearReset: false });
  });

  it("dado a ativa em 98% com o reset perto, quando decide, então sai pelo teto e a frase cita o teto", () => {
    // Given
    const scenario = pair(
      { five: 98, fiveReset: iso(NOW, 20 * MIN), week: 10, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitThreshold);
    expect(decision.message).toContain("reset da janela de 5 h em 20 min");
    expect(decision.message).toContain("chegou ao teto de 98%");
  });

  it("dado a ativa abaixo do limiar e sem colheita, quando decide, então mantém e diz quando sai", () => {
    // Given
    const scenario = pair(
      { five: 40, fiveReset: iso(NOW, 3 * HOUR), week: 30, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.message).toContain("saio em 90%");
    expect(decision.plan?.exitAtPercent).toBe(90);
  });

  it("dado a ativa bloqueada dentro do intervalo mínimo, quando decide, então troca mesmo assim", () => {
    // Given
    const scenario = pair(
      { five: 100, fiveReset: iso(NOW, HOUR), week: 20, weekReset: FAR },
      { five: 5, week: 10, weekReset: OTHER_FAR },
      { lastSwapAt: iso(NOW, -MIN) },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ExitBlocked);
    expect(decision.plan).toMatchObject({
      limitingWindow: WorstWindow.Blocked,
      nearReset: false,
      exitAtPercent: 90,
      projectedPercent: null,
    });
  });

  it("dado a ativa bloqueada e nenhuma candidata, quando decide, então espera (contrato do roteador)", () => {
    // Given
    const scenario = pair(
      { five: 100, fiveReset: iso(NOW, HOUR), week: 20, weekReset: FAR },
      { five: 100, fiveReset: iso(NOW, 2 * HOUR), week: 20, weekReset: FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Wait);
    expect(decision.reason).toBe(UnattendedReason.NoCandidate);
    expect(decision.ranking).toEqual([]);
    expect(decision.comebackAt?.toISOString()).toBe(iso(NOW, HOUR));
  });
});

describe("troca inteligente: projeção do ritmo de consumo", () => {
  const ACTIVE = { five: 85, fiveReset: iso(NOW, 2 * HOUR), week: 10, weekReset: FAR };
  const OTHER = { five: 5, week: 10, weekReset: OTHER_FAR };

  it("dado 70% há 10 min e 85% agora no mesmo período, quando decide, então projeta 100% e sai antes de estourar", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: ACTIVE.fiveReset, measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ExitProjected);
    expect(decision.plan?.projectedPercent).toBeCloseTo(100, 5);
    expect(decision.message).toContain(
      "no ritmo das últimas medições chega a 100% em 10 min: saio antes de estourar",
    );
  });

  it("dado o ponto anterior de outro período da janela (outro reset), quando decide, então ignora o ponto e não projeta", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: iso(NOW, -3 * HOUR), measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.plan?.projectedPercent).toBeNull();
  });

  it("dado o ponto anterior fora do lookback de 30 min, quando decide, então ignora o ponto", () => {
    // Given
    const history = { a: [{ five: 70, fiveReset: ACTIVE.fiveReset, measuredAt: iso(NOW, -40 * MIN) }] };
    // When
    const decision = decide(pair(ACTIVE, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
    expect(decision.plan?.projectedPercent).toBeNull();
  });

  it("dado o reset em 3 min e um ritmo que estouraria em 10 min, quando decide, então a projeção para no reset e a ativa fica", () => {
    // Given
    const reset = iso(NOW, 3 * MIN);
    const active = { five: 97, fiveReset: reset, week: 10, weekReset: FAR };
    const history = { a: [{ five: 93, fiveReset: reset, measuredAt: iso(NOW, -10 * MIN) }] };
    // When
    const decision = decide(pair(active, OTHER, { history }));
    // Then
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
    expect(decision.plan?.projectedPercent).toBeCloseTo(98.2, 5);
  });
});

describe("troca inteligente: ordem de destino e candidatas", () => {
  it("dado várias candidatas acima do limiar com resets diferentes, quando a ativa sai, então vai para a que expira antes e é mais leve que a ativa", () => {
    // Given
    const scenario: Scenario = {
      now: NOW,
      active: "a",
      accounts: [{ id: "a" }, { id: "x" }, { id: "y" }],
      usage: {
        a: { five: 5, week: 95, weekReset: FAR },
        x: { five: 5, week: 93, weekReset: iso(NOW, 4 * DAY) },
        y: { five: 5, week: 94, weekReset: iso(NOW, 2 * DAY) },
      },
      lastSwapAt: iso(NOW, -3 * HOUR),
    };
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.to).toBe("y");
    expect(decision.ranking.map((entry) => entry.accountId)).toEqual(["y", "x"]);
  });

  it("dado candidatas acima do limiar mais pesadas que a ativa, quando a ativa sai no limiar, então fica nela (NoLighterAccount)", () => {
    // Given
    const scenario: Scenario = {
      now: NOW,
      active: "a",
      accounts: [{ id: "a" }, { id: "x" }],
      usage: { a: { five: 5, week: 91, weekReset: FAR }, x: { five: 5, week: 94, weekReset: OTHER_FAR } },
      lastSwapAt: iso(NOW, -3 * HOUR),
    };
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.ranking).toHaveLength(1);
  });

  it("dado candidata com folga de 3%, quando a ativa sai, então ela é excluída com o motivo e os números", () => {
    // Given
    const scenario = pair(
      { five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: FAR },
      { five: 5, week: 97, weekReset: OTHER_FAR },
    );
    // When
    const decision = decide(scenario);
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.excluded).toEqual([
      { accountId: "b", reason: "folga de 3%, abaixo do mínimo de 5% para receber o slot" },
    ]);
  });

  it("dado candidata não medida, quando a ativa sai, então ela nunca é candidata", () => {
    // Given
    const scenario = pair({ five: 95, fiveReset: iso(NOW, 3 * HOUR), week: 10, weekReset: FAR }, {});
    const unmeasured: Scenario = { ...scenario, usage: { a: scenario.usage.a ?? {} } };
    // When
    const decision = decide(unmeasured);
    // Then
    expect(decision.ranking).toEqual([]);
    expect(decision.excluded).toEqual([{ accountId: "b", reason: "uso não medido" }]);
  });
});

describe("troca inteligente: volta para a classe preferida", () => {
  const personalActive = (preferredExpiresInDays: number, activeWeekResetDays: number): Scenario => ({
    now: NOW,
    active: "p",
    accounts: [{ id: "p", cls: "personal" }, { id: "w" }],
    usage: {
      p: {
        five: 10,
        fiveReset: iso(NOW, 3 * HOUR),
        week: 30,
        weekReset: iso(NOW, activeWeekResetDays * DAY),
      },
      w: { five: 5, week: 60, weekReset: iso(NOW, preferredExpiresInDays * DAY) },
    },
    lastSwapAt: iso(NOW, -3 * HOUR),
  });

  it("dado a folga da ativa expirando antes da preferida, quando decide, então não volta", () => {
    // When: a ativa pessoal tem a pior janela (semana 30%) expirando em 2 dias; a preferida em 4
    const decision = decide(personalActive(4, 2));
    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("dado a folga da preferida expirando antes da da ativa, quando decide, então volta", () => {
    // When
    const decision = decide(personalActive(2, 5));
    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.reason).toBe(UnattendedReason.ReturnPreferred);
    expect(decision.to).toBe("w");
  });
});

describe("troca inteligente: duração em português", () => {
  it("dado durações de segundos a dias, quando descreve, então usa min, h e dias", () => {
    // When / Then
    expect(describeDuration(30_000)).toBe("menos de 1 min");
    expect(describeDuration(18 * MIN)).toBe("18 min");
    expect(describeDuration(6 * HOUR)).toBe("6 h");
    expect(describeDuration(5 * DAY + 14 * HOUR)).toBe("5 dias");
    expect(describeDuration(DAY)).toBe("1 dia");
  });
});
