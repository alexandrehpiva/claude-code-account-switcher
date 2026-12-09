import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReservationConflictError, ReservationStore } from "../src/registry/reservations.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

const MINUTE = 60_000;

describe("registry: reservations", () => {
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

  it("given a reservation was made, when listing, then it returns the active reservation with expiry from the injected clock", async () => {
    // When
    await store.reserve({
      accountId: "a",
      holder: "user",
      reason: "user session",
      ttlMs: 30 * MINUTE,
    });

    // Then
    expect(await store.list()).toEqual([
      {
        accountId: "a",
        holder: "user",
        reason: "user session",
        expiresAt: "2026-12-07T15:30:00.000Z",
      },
    ]);
  });

  it("given an expired reservation, when the clock passes its expiry, then it disappears from the file by itself", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: 10 * MINUTE });

    // When
    clock.advance(11 * MINUTE);

    // Then
    expect(await store.list()).toEqual([]);
    const { readFile } = await import("node:fs/promises");
    expect(JSON.parse(await readFile(box.paths.reservationsFile, "utf8")).reservations).toEqual([]);
  });

  it("given a reservation held by another holder, when trying to reserve, then it fails with a conflict message", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: 10 * MINUTE });

    // When
    const attempt = store.reserve({ accountId: "a", holder: "user", reason: "x", ttlMs: MINUTE });

    // Then
    await expect(attempt).rejects.toBeInstanceOf(ReservationConflictError);
    await expect(attempt).rejects.toThrow("is already reserved by agent");
  });

  it("given the same holder, when reserving again, then it renews the expiry without duplicating", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: 10 * MINUTE });
    clock.advance(5 * MINUTE);

    // When
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: 10 * MINUTE });

    // Then
    const reservations = await store.list();
    expect(reservations).toHaveLength(1);
    expect(reservations[0]?.expiresAt).toBe("2026-12-07T15:15:00.000Z");
  });

  it("given an expired reservation of another holder, when reserving, then there is no conflict", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: MINUTE });
    clock.advance(2 * MINUTE);

    // When
    const reservation = await store.reserve({
      accountId: "a",
      holder: "user",
      reason: "",
      ttlMs: MINUTE,
    });

    // Then
    expect(reservation.holder).toBe("user");
  });

  it("given a reservation, when releasing, then it disappears; releasing again reports there was none; a wrong holder is refused", async () => {
    // Given
    await store.reserve({ accountId: "a", holder: "agent", reason: "turn", ttlMs: 10 * MINUTE });

    // When / Then
    await expect(store.release("a", "launcher")).rejects.toBeInstanceOf(ReservationConflictError);
    expect(await store.release("a", "agent")).toBe(true);
    expect(await store.release("a")).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it("given a reservations.json written with the old holder names, when listing and releasing, then they are read as user and agent and rewritten with the new names", async () => {
    // Given
    const expiresAt = new Date(NOW.getTime() + 10 * MINUTE).toISOString();
    await mkdir(dirname(box.paths.reservationsFile), { recursive: true });
    await writeFile(
      box.paths.reservationsFile,
      JSON.stringify({
        version: 1,
        reservations: [
          { accountId: "a", holder: "owner-session", reason: "x", expiresAt },
          { accountId: "b", holder: "assistant", reason: "y", expiresAt },
          { accountId: "c", holder: "launcher", reason: "z", expiresAt },
        ],
      }),
    );
    // When
    const holders = (await store.list()).map((entry) => entry.holder);
    // Then
    expect(holders).toEqual(["user", "agent", "launcher"]);
    expect(await store.release("a", "user")).toBe(true);
    const stored = JSON.parse(await readFile(box.paths.reservationsFile, "utf8")) as {
      reservations: { holder: string }[];
    };
    expect(stored.reservations.map((entry) => entry.holder)).toEqual(["agent", "launcher"]);
  });
});
