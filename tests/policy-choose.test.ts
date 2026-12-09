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

describe("policy: account choice", () => {
  it("given A at 90% and B at 20%, when it chooses, then B, with A second in the ranking", () => {
    // When
    const choice = choose({ accounts: [a, b], samples: [usage("a", 90), usage("b", 20)] });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["b", "a"]);
    expect(choice.ranking[0]?.score).toBe(80);
  });

  it("given an account blocked until the reset, when it chooses, then it is skipped with the time in the explanation", () => {
    // Given
    const blocked = usage("a", 100, { blocked: true, fiveHourResetsAt: SOON });

    // When
    const choice = choose({ accounts: [a, b], samples: [blocked, usage("b", 95)] });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.excluded).toEqual([
      { accountId: "a", reason: "Blocked by a usage limit until 2026-12-07 17:00 UTC." },
    ]);
  });

  it("given a block whose reset has passed, when it chooses, then the account is valid again (stale sample)", () => {
    // Given
    const stale = usage("a", 100, { blocked: true, fiveHourResetsAt: PAST });

    // When
    const choice = choose({ accounts: [a], samples: [stale] });

    // Then
    expect(choice.accountId).toBe("a");
    expect(choice.ranking[0]?.score).toBe(100);
  });

  it("given a work folder, when it chooses, then the personal account is left out by the policy", () => {
    // When
    const choice = choose({
      accounts: [c, a],
      samples: [usage("c", 0), usage("a", 80)],
      folder: `${HOME}/Documents/work/project`,
    });

    // Then
    expect(choice.accountId).toBe("a");
    expect(choice.excluded[0]).toMatchObject({ accountId: "c" });
    expect(choice.excluded[0]?.reason).toContain("Not allowed");
  });

  it("given two accounts of the same real account, when it chooses, then it counts once", () => {
    // Given
    const twin = makeAccount({ id: "a-copy", accountHash: "aaaaaa" });

    // When
    const choice = choose({
      accounts: [a, twin, b],
      samples: [usage("a", 10), usage("a-copy", 10), usage("b", 50)],
    });

    // Then
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["a", "b"]);
    expect(choice.excluded).toEqual([
      { accountId: "a-copy", reason: "It is the same real account as a; it counts once." },
    ]);
  });

  it("given a reservation by another holder, when it is background work, then the account is skipped", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "owner-session",
      reason: "owner session",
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
    expect(choice.excluded[0]?.reason).toContain("Reserved by owner-session");
  });

  it("given a reservation by another holder, when it is urgent, then it uses the account but warns", () => {
    // Given
    const reservation: Reservation = {
      accountId: "a",
      holder: "assistant",
      reason: "turn",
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
    expect(choice.ranking[0]?.notes.join(" ")).toContain("Notice: reserved by assistant");
  });

  it("given a reservation by the same holder or an expired one, when it chooses, then it does not count against", () => {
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

  it("given a reservation on a duplicated account, when it chooses, then it applies to the other folder of the same real account", () => {
    // Given
    const twin = makeAccount({ id: "a-copy", accountHash: "aaaaaa" });
    const reservation: Reservation = { accountId: "a", holder: "assistant", reason: "", expiresAt: SOON };

    // When
    const choice = choose({
      accounts: [a, twin, b],
      samples: [usage("a", 0), usage("a-copy", 0), usage("b", 90)],
      reservations: [reservation],
    });

    // Then
    expect(choice.accountId).toBe("b");
    expect(choice.excluded.map((entry) => entry.accountId)).toEqual(["a", "a-copy"]);
  });

  it("given a headroom tie, when it chooses, then the nearest reset wins", () => {
    // When
    const choice = choose({
      accounts: [a, b],
      samples: [usage("a", 40, { fiveHourResetsAt: LATER }), usage("b", 40, { fiveHourResetsAt: SOON })],
    });

    // Then
    expect(choice.accountId).toBe("b");
  });

  it("given an account without a measurement, when it chooses, then it goes to the end with a notice", () => {
    // When
    const choice = choose({ accounts: [a, b], samples: [usage("b", 95)] });

    // Then
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["b", "a"]);
    expect(choice.ranking[1]?.notes.join(" ")).toContain("Usage not measured");
  });

  it("given that no account qualifies, when it chooses, then accountId is null and all are explained", () => {
    // Given
    const blocked = usage("a", 100, { blocked: true, fiveHourResetsAt: SOON });

    // When
    const choice = choose({ accounts: [a], samples: [blocked] });

    // Then
    expect(choice.accountId).toBeNull();
    expect(choice.excluded).toHaveLength(1);
  });
});
