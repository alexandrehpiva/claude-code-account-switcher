import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  identityOf,
  PriorityEndReason,
  PriorityPhase,
  type PriorityState,
  PriorityStore,
} from "../src/auto/priority-store.js";
import { Origin } from "../src/core/origin.js";
import { makeSandbox } from "./registry-support.js";

const T0 = new Date("2026-12-15T14:00:00.000Z");

function stateOf(overrides: Partial<PriorityState> = {}): PriorityState {
  return {
    accountId: "work-b",
    startedAt: T0.toISOString(),
    until: new Date(T0.getTime() + 5 * 3_600_000).toISOString(),
    stopAtPercent: 100,
    phase: PriorityPhase.Holding,
    phaseSince: T0.toISOString(),
    waiting: null,
    relayingTo: null,
    returnAt: null,
    origin: Origin.App,
    ...overrides,
  };
}

async function storeOf() {
  const sandbox = await makeSandbox();
  const store = new PriorityStore(sandbox.paths.priorityFile, sandbox.paths.priorityLastEndFile);
  return { sandbox, store };
}

describe("priority store", () => {
  it("given no file, when loading, then there is no priority and nothing is flagged", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      // When / Then
      expect(await store.load()).toEqual({ priority: null, invalid: false });
      expect(await store.lastEnd()).toBeNull();
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a started priority, when reading the file, then it is version 1, private (0600) and survives a new store (restart)", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      const state = stateOf();
      // When
      expect(await store.start(state, T0)).toBeNull();
      // Then
      const raw = JSON.parse(await readFile(sandbox.paths.priorityFile, "utf8")) as Record<string, unknown>;
      expect(raw.version).toBe(1);
      expect(raw.until).toBe(state.until);
      expect((await stat(sandbox.paths.priorityFile)).mode & 0o777).toBe(0o600);
      const reopened = new PriorityStore(sandbox.paths.priorityFile, sandbox.paths.priorityLastEndFile);
      expect(await reopened.load()).toEqual({ priority: state, invalid: false });
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a priority in force, when another starts, then the first is recorded as replaced", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      await store.start(stateOf(), T0);
      const later = new Date(T0.getTime() + 60_000);
      // When
      const replaced = await store.start(
        stateOf({ accountId: "work-c", startedAt: later.toISOString() }),
        later,
      );
      // Then
      expect(replaced?.accountId).toBe("work-b");
      expect((await store.load()).priority?.accountId).toBe("work-c");
      expect(await store.lastEnd()).toEqual({
        accountId: "work-b",
        at: later.toISOString(),
        reason: PriorityEndReason.Replaced,
      });
    } finally {
      await sandbox.cleanup();
    }
  });

  it.each([
    ["not JSON", "{not json"],
    ["an unknown field", JSON.stringify({ ...stateOf(), version: 1, extra: true })],
    ["a wrong version", JSON.stringify({ ...stateOf(), version: 2 })],
    ["a phase that does not exist", JSON.stringify({ ...stateOf(), version: 1, phase: "sleeping" })],
  ])(
    "given a file with %s, when loading, then it is ignored and flagged, never thrown",
    async (_name, text) => {
      // Given
      const { sandbox, store } = await storeOf();
      try {
        await mkdir(sandbox.home, { recursive: true });
        await writeFile(sandbox.paths.priorityFile, text, { mode: 0o600 });
        // When
        const loaded = await store.load();
        // Then
        expect(loaded).toEqual({ priority: null, invalid: true });
      } finally {
        await sandbox.cleanup();
      }
    },
  );

  it("given a phase change, when set for the same priority, then it is written; for another priority it is not", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      const state = stateOf();
      await store.start(state, T0);
      const patch = {
        phase: PriorityPhase.Relaying,
        phaseSince: "2026-12-15T15:00:00.000Z",
        waiting: null,
        relayingTo: "work-c",
        returnAt: "2026-12-15T16:00:00.000Z",
      };
      // When
      const stale = await store.setPhase(
        { accountId: "work-b", startedAt: "2026-01-01T00:00:00.000Z" },
        patch,
      );
      const fresh = await store.setPhase(identityOf(state), patch);
      // Then
      expect(stale).toBeNull();
      expect(fresh).toMatchObject({ phase: "relaying", relayingTo: "work-c" });
      expect((await store.load()).priority).toMatchObject({
        phase: "relaying",
        returnAt: "2026-12-15T16:00:00.000Z",
      });
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given the end of a priority, when two runs end it together, then it is removed once and recorded once", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      const state = stateOf();
      await store.start(state, T0);
      const end = new Date(T0.getTime() + 3_600_000);
      // When
      const results = await Promise.all([
        store.end(PriorityEndReason.Expired, end, identityOf(state)),
        store.end(PriorityEndReason.Expired, end, identityOf(state)),
      ]);
      // Then
      expect(results.filter((entry) => entry !== null)).toHaveLength(1);
      expect(await store.load()).toEqual({ priority: null, invalid: false });
      expect(await store.lastEnd()).toEqual({
        accountId: "work-b",
        at: end.toISOString(),
        reason: PriorityEndReason.Expired,
      });
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given a priority that was replaced meanwhile, when the old one is ended by identity, then the new one stays", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      const first = stateOf();
      await store.start(first, T0);
      await store.start(stateOf({ accountId: "work-c", startedAt: "2026-12-15T14:05:00.000Z" }), T0);
      // When
      const ended = await store.end(PriorityEndReason.Expired, T0, identityOf(first));
      // Then
      expect(ended).toBeNull();
      expect((await store.load()).priority?.accountId).toBe("work-c");
    } finally {
      await sandbox.cleanup();
    }
  });

  it("given an extension, when the end is moved, then only the end instant changes", async () => {
    // Given
    const { sandbox, store } = await storeOf();
    try {
      const state = stateOf();
      await store.start(state, T0);
      // When
      const next = await store.setUntil(identityOf(state), "2026-12-15T21:00:00.000Z");
      // Then
      expect(next).toEqual({ ...state, until: "2026-12-15T21:00:00.000Z" });
    } finally {
      await sandbox.cleanup();
    }
  });
});
