import { describe, expect, it } from "vitest";
import type { AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { chooseAccount, type Urgency } from "../src/policy/choose.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { makeAccount, NOW } from "./registry-support.js";

const HOME = "/home/user";
const SOON = "2026-12-07T17:00:00.000Z";
const LATER = "2026-12-07T20:00:00.000Z";
const PAST = "2026-12-07T10:00:00.000Z";

function usage(
  accountId: string,
  fiveHourPercent: number | null,
  extra: Partial<UsageSample> = {},
): UsageSample {
  return {
    accountId,
    measuredAt: NOW.toISOString(),
    source: "fixture",
    fiveHourPercent,
    fiveHourResetsAt: fiveHourPercent === null ? null : LATER,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
    ...extra,
  };
}

function choose(options: {
  accounts: AccountRecord[];
  samples: UsageSample[];
  folder?: string;
  urgency?: Urgency;
  holder?: string;
  reservations?: Reservation[];
}) {
  return chooseAccount({
    folder: options.folder ?? `${HOME}/Projects/hobby`,
    urgency: options.urgency ?? "background",
    ...(options.holder ? { holder: options.holder } : {}),
    accounts: options.accounts,
    usage: new Map(options.samples.map((sample) => [sample.accountId, sample])),
    policy: PROPOSED_POLICY,
    reservations: options.reservations ?? [],
    now: NOW,
    userHome: HOME,
  });
}

const a = makeAccount({ id: "a", accountHash: "aaaaaa" });
const b = makeAccount({ id: "b", accountHash: "bbbbbb" });
const c = makeAccount({ id: "c", accountHash: "cccccc", class: "personal" });

describe("policy: escolha de conta", () => {
  it("dado A a 90% e B a 20%, quando escolhe, então B, com A em segundo na ordem", () => {
    // When
    const choice = choose({ accounts: [a, b], samples: [usage("a", 90), usage("b", 20)] });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["b", "a"]);
    expect(choice.ranking[0]?.score).toBe(80);
  });

  it("dado conta bloqueada até o reset, quando escolhe, então é pulada com o horário na explicação", () => {
    // Given
    const blocked = usage("a", 100, { blocked: true, fiveHourResetsAt: SOON });

    // When
    const choice = choose({ accounts: [a, b], samples: [blocked, usage("b", 95)] });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.excluded).toEqual([
      { accountId: "a", reason: "Bloqueada por limite de uso até 07/12 14:00." },
    ]);
  });

  it("dado bloqueio cujo reset já passou, quando escolhe, então a conta volta a valer (amostra velha)", () => {
    // Given
    const stale = usage("a", 100, { blocked: true, fiveHourResetsAt: PAST });

    // When
    const choice = choose({ accounts: [a], samples: [stale] });

    // Then
    expect(choice.accountId).toBe("a");
    expect(choice.ranking[0]?.score).toBe(100);
  });

  it("dado pasta de Trabalho, quando escolhe, então a conta pessoal fica de fora pela política", () => {
    // When
    const choice = choose({
      accounts: [c, a],
      samples: [usage("c", 0), usage("a", 80)],
      folder: `${HOME}/Documents/work/projeto`,
    });

    // Then
    expect(choice.accountId).toBe("a");
    expect(choice.excluded[0]).toMatchObject({ accountId: "c" });
    expect(choice.excluded[0]?.reason).toContain("Não pode");
  });

  it("dado duas contas da mesma conta real, quando escolhe, então conta uma vez só", () => {
    // Given
    const twin = makeAccount({ id: "a-copia", accountHash: "aaaaaa" });

    // When
    const choice = choose({
      accounts: [a, twin, b],
      samples: [usage("a", 10), usage("a-copia", 10), usage("b", 50)],
    });

    // Then
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["a", "b"]);
    expect(choice.excluded).toEqual([
      { accountId: "a-copia", reason: "É a mesma conta real de a; ela conta uma vez só." },
    ]);
  });

  it("dado reserva de outro titular, quando é segundo plano, então a conta é pulada", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "owner-session",
      reason: "sessão do dono",
      expiresAt: SOON,
    };

    // When
    const choice = choose({
      accounts: [a, b],
      samples: [usage("a", 0), usage("b", 70)],
      reservations: [reservation],
    });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.excluded[0]?.reason).toContain("Reservada por owner-session");
  });

  it("dado reserva de outro titular, quando é urgente, então usa a conta mas avisa", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "assistant",
      reason: "turno",
      expiresAt: SOON,
    };

    // When
    const choice = choose({
      accounts: [a, b],
      samples: [usage("a", 0), usage("b", 70)],
      reservations: [reservation],
      urgency: "interactive",
    });

    // Then
    expect(choice.accountId).toBe("a");
    expect(choice.ranking[0]?.notes.join(" ")).toContain("Aviso: reservada por assistant");
  });

  it("dado reserva do próprio titular ou já vencida, quando escolhe, então não conta contra", () => {
    // Given
    const own: Reservation = { accountId: "a", holder: "assistant", reason: "", expiresAt: SOON };
    const expired: Reservation = { accountId: "b", holder: "launcher", reason: "", expiresAt: PAST };

    // When
    const choice = choose({
      accounts: [a, b],
      samples: [usage("a", 0), usage("b", 0)],
      reservations: [own, expired],
      holder: "assistant",
    });

    // Then
    expect(choice.ranking).toHaveLength(2);
    expect(choice.excluded).toEqual([]);
  });

  it("dado reserva em uma conta duplicada, quando escolhe, então vale para a outra pasta da mesma conta real", () => {
    // Given
    const twin = makeAccount({ id: "a-copia", accountHash: "aaaaaa" });
    const reservation: Reservation = { accountId: "a", holder: "assistant", reason: "", expiresAt: SOON };

    // When
    const choice = choose({
      accounts: [a, twin, b],
      samples: [usage("a", 0), usage("a-copia", 0), usage("b", 90)],
      reservations: [reservation],
    });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.excluded.map((entry) => entry.accountId)).toEqual(["a", "a-copia"]);
  });

  it("dado empate de folga, quando escolhe, então vence o reset mais próximo", () => {
    // When
    const choice = choose({
      accounts: [a, b],
      samples: [usage("a", 40, { fiveHourResetsAt: LATER }), usage("b", 40, { fiveHourResetsAt: SOON })],
    });

    // Then
    expect(choice.accountId).toBe("b");
  });

  it("dado conta sem medição, quando escolhe, então vai para o fim com aviso", () => {
    // When
    const choice = choose({ accounts: [a, b], samples: [usage("b", 95)] });

    // Then
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["b", "a"]);
    expect(choice.ranking[1]?.notes.join(" ")).toContain("Uso não medido");
  });

  it("dado que nenhuma conta serve, quando escolhe, então accountId nulo e todas explicadas", () => {
    // Given
    const blocked = usage("a", 100, { blocked: true, fiveHourResetsAt: SOON });

    // When
    const choice = choose({ accounts: [a], samples: [blocked] });

    // Then
    expect(choice.accountId).toBeNull();
    expect(choice.excluded).toHaveLength(1);
  });
});
