import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReservationConflictError, ReservationStore } from "../src/registry/reservations.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const MINUTE = 60_000;

describe("registry: reservas", () => {
  let box: Sandbox;
  let clock: FakeClock;
  let store: ReservationStore;
  beforeEach(async () => {
    box = await makeSandbox();
    clock = new FakeClock(NOW);
    store = new ReservationStore(box.paths.reservationsFile, clock);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  it("dado reserva feita, quando lista, então devolve a reserva vigente com validade pelo relógio injetado", async () => {
    // When
    await store.reserve({
      accountId: "a",
      holder: "owner-session",
      reason: "sessão do dono",
      ttlMs: 30 * MINUTE,
    });

    // Then
    expect(await store.list()).toEqual([
      {
        accountId: "a",
        holder: "owner-session",
        reason: "sessão do dono",
        expiresAt: "2026-12-07T15:30:00.000Z",
      },
    ]);
  });

  it("dado reserva vencida, quando o relógio passa da validade, então ela some sozinha do arquivo", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: 10 * MINUTE });

    // When
    clock.advance(11 * MINUTE);

    // Then
    expect(await store.list()).toEqual([]);
    const { readFile } = await import("node:fs/promises");
    expect(JSON.parse(await readFile(box.paths.reservationsFile, "utf8")).reservations).toEqual([]);
  });

  it("dado reserva de outro titular, quando tenta reservar, então conflito com texto em português", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: 10 * MINUTE });

    // When
    const attempt = store.reserve({ accountId: "a", holder: "owner-session", reason: "x", ttlMs: MINUTE });

    // Then
    await expect(attempt).rejects.toBeInstanceOf(ReservationConflictError);
    await expect(attempt).rejects.toThrow("já está reservada por assistant");
  });

  it("dado o mesmo titular, quando reserva de novo, então renova a validade sem duplicar", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: 10 * MINUTE });
    clock.advance(5 * MINUTE);

    // When
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: 10 * MINUTE });

    // Then
    const reservations = await store.list();
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.expiresAt).toBe("2026-12-07T15:15:00.000Z");
  });

  it("dado reserva vencida de outro titular, quando reserva, então não há conflito", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: MINUTE });
    clock.advance(2 * MINUTE);

    // When
    const reservation = await store.reserve({
      accountId: "a",
      holder: "owner-session",
      reason: "",
      ttlMs: MINUTE,
    });

    // Then
    expect(reservation.holder).toBe("owner-session");
  });

  it("dado reserva, quando libera, então some; liberar de novo diz que não havia; titular errado é recusado", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "assistant", reason: "turno", ttlMs: 10 * MINUTE });

    // When / Then
    await expect(store.release("a", "launcher")).rejects.toBeInstanceOf(ReservationConflictError);
    expect(await store.release("a", "assistant")).toBe(true);
    expect(await store.release("a")).toBe(false);
    expect(await store.list()).toEqual([]);
  });
});
