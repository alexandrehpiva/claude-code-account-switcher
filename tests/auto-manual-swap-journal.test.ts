import { describe, expect, it } from "vitest";
import { lastManualSwapAt, manualSwapRespect } from "../src/auto/manual-swap.js";
import { Origin, type OriginName } from "../src/core/origin.js";
import { JournalKind, SwapOutcome, type SwapOutcomeName } from "../src/swap/constants.js";
import { JournalStore } from "../src/swap/journal.js";
import { FakeClock, makeSandbox, NOW } from "./registry-support.js";

async function withJournals<T>(
  body: (
    add: (at: number, origin: OriginName | undefined, outcome?: SwapOutcomeName) => Promise<void>,
    sandbox: Awaited<ReturnType<typeof makeSandbox>>,
    clock: FakeClock,
  ) => Promise<T>,
): Promise<T> {
  const sandbox = await makeSandbox();
  const clock = new FakeClock(NOW);
  try {
    const add = async (
      minutesAgo: number,
      origin: OriginName | undefined,
      outcome: SwapOutcomeName = SwapOutcome.Committed,
    ) => {
      const writer = new FakeClock(new Date(NOW.getTime() - minutesAgo * 60_000));
      const store = new JournalStore(sandbox.paths.journalDir, writer);
      const record = await store.create({
        kind: JournalKind.Swap,
        from: "work-a",
        to: "work-b",
        fromHash: null,
        toHash: null,
        ...(origin === undefined ? {} : { origin }),
      });
      await store.finish(record, outcome, null);
    };
    return await body(add, sandbox, clock);
  } finally {
    await sandbox.cleanup();
  }
}

describe("the last manual swap, from the journal", () => {
  it.each([Origin.ManualSwap, Origin.App])(
    "given a committed swap with origin %s, when it is looked up, then its instant is returned",
    (origin) =>
      withJournals(async (add, { paths }, clock) => {
        // Given
        await add(2, origin);

        // When
        const at = await lastManualSwapAt(paths, clock);

        // Then
        expect(at?.toISOString()).toBe(new Date(NOW.getTime() - 2 * 60_000).toISOString());
      }),
  );

  it.each([
    Origin.Scheduled,
    Origin.LimitHook,
    Origin.ManualAuto,
    Origin.Client,
    Origin.Agent,
    Origin.External,
  ])(
    "given the newest committed swap came from %s, when it is looked up, then there is no manual swap",
    (origin) =>
      withJournals(async (add, { paths }, clock) => {
        // Given
        await add(2, origin);

        // When / Then
        expect(await lastManualSwapAt(paths, clock)).toBeNull();
      }),
  );

  it("given a manual swap followed by an automatic one, when it is looked up, then the owner's choice is not the one in the slot", () =>
    withJournals(async (add, { paths }, clock) => {
      // Given
      await add(10, Origin.ManualSwap);
      await add(3, Origin.Scheduled);

      // When / Then
      expect(await lastManualSwapAt(paths, clock)).toBeNull();
    }));

  it("given a manual swap that was refused after an older committed one, when it is looked up, then only committed swaps count", () =>
    withJournals(async (add, { paths }, clock) => {
      // Given
      await add(20, Origin.ManualSwap);
      await add(2, Origin.ManualSwap, SwapOutcome.Refused);

      // When
      const at = await lastManualSwapAt(paths, clock);

      // Then
      expect(at?.toISOString()).toBe(new Date(NOW.getTime() - 20 * 60_000).toISOString());
    }));

  it("given a journal without origin or no journal at all, when it is looked up, then there is nothing to respect", () =>
    withJournals(async (add, { paths }, clock) => {
      // Given: no folder yet
      expect(await lastManualSwapAt(paths, clock)).toBeNull();
      await add(2, undefined);

      // When / Then
      expect(await lastManualSwapAt(paths, clock)).toBeNull();
    }));

  it("given the knob is 0, when the input is built, then it is null without reading anything; on, it carries the minutes", () =>
    withJournals(async (add, { paths }, clock) => {
      // Given
      await add(1, Origin.App);

      // When / Then
      expect(await manualSwapRespect(paths, clock, 0)).toBeNull();
      expect(await manualSwapRespect(paths, clock, 30)).toMatchObject({ minutes: 30 });
    }));
});
