import { describe, expect, it } from "vitest";
import {
  decideUnattended,
  RejectionCode,
  UnattendedAction,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import type { AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState } from "../src/swap/state-store.js";
import { decideCapacity, risingHistory } from "./auto-capacity-support.js";
import { at, configOf, DAY, decide, HOUR, MIN, NOW, sample, type Win } from "./auto-decision-support.js";
import {
  enableWaiting,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
} from "./auto-unattended-support.js";
import { account, hashFor } from "./integration-support.js";

const FAR_WEEK = at(3 * DAY);
const ACTIVE_BLOCKED: Win = { five: 100, fiveReset: at(HOUR), week: 40, weekReset: FAR_WEEK, blocked: true };
const ACTIVE_HIGH: Win = { five: 95, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR_WEEK };

interface OtherSpec {
  readonly id: string;
  readonly win: Win | null;
  readonly hash?: string;
  readonly personal?: boolean;
  readonly obsolete?: boolean;
}

/** Active `a` plus the given others; one builder for the cases that need reservations, policy, hash or the vault copy. */
function decideWith(
  active: Win,
  others: readonly OtherSpec[],
  extra: { reservations?: Reservation[]; folders?: string[] } = {},
) {
  const records: AccountRecord[] = [
    account("a", { class: "work" }),
    ...others.map((other) =>
      account(other.id, {
        class: other.personal === true ? "personal" : "work",
        ...(other.hash === undefined ? {} : { accountHash: other.hash }),
      }),
    ),
  ];
  const entry = (
    id: string,
    state: typeof VaultState.Active | typeof VaultState.Parked,
    obsolete: boolean,
  ) => ({
    state,
    accountHash: records.find((record) => record.id === id)?.accountHash ?? hashFor(id),
    vaultObsolete: obsolete,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  const usage = new Map<string, UsageSample>([["a", sample("a", active)]]);
  for (const other of others) if (other.win !== null) usage.set(other.id, sample(other.id, other.win));
  return decideUnattended({
    config: configOf(),
    views: buildAccountViews(records, {
      ...emptyState(),
      activeAccountId: "a",
      accounts: {
        a: entry("a", VaultState.Active, false),
        ...Object.fromEntries(
          others.map((other) => [other.id, entry(other.id, VaultState.Parked, other.obsolete === true)]),
        ),
      },
    }),
    activeAccountId: "a",
    usage,
    policy: PROPOSED_POLICY,
    reservations: extra.reservations ?? [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: extra.folders ?? [],
    foldersUnknown: false,
    timeZone: "UTC",
    lastSwapAt: null,
  });
}

const CALM: Win = { five: 10, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR_WEEK };
const codes = (decision: ReturnType<typeof decideWith>) =>
  Object.fromEntries(decision.rejected.map((entry) => [entry.accountId, entry.reason]));

describe("decisions explain the accounts they did not choose", () => {
  it("given every account blocked, when it waits, then rejected carries blocked-until with the instant and the message names it without an email", () => {
    // When
    const decision = decide({
      active: ACTIVE_BLOCKED,
      other: { five: 100, fiveReset: at(10 * MIN), week: 40, weekReset: FAR_WEEK, blocked: true },
    });
    // Then
    expect(decision.action).toBe(UnattendedAction.Wait);
    expect(decision.rejected).toEqual([{ accountId: "b", reason: `blocked-until ${at(10 * MIN)}` }]);
    expect(decision.message).toContain("Not chosen: b (blocked until 2026-12-09 12:10 UTC).");
    expect(decision.message).not.toContain("@");
  });

  it("given the active account at 95% and the only other one at 96% of the 5 h window, when it keeps, then no-lighter names the window", () => {
    // When
    const decision = decide({
      active: ACTIVE_HIGH,
      other: { five: 96, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR_WEEK },
      config: { minCandidateSlackPercent: 1 },
    });
    // Then
    expect(decision.reason).toBe(UnattendedReason.NoLighterAccount);
    expect(decision.rejected).toEqual([{ accountId: "b", reason: RejectionCode.FiveHourAboveThreshold }]);
    expect(decision.message).toContain("Not chosen: b (5 h window above the threshold).");
  });

  it("given the other account above the threshold in the week, when it keeps, then the code is the week one", () => {
    const decision = decide({
      active: ACTIVE_HIGH,
      other: { five: 5, fiveReset: at(3 * HOUR), week: 97, weekReset: FAR_WEEK },
      config: { minCandidateSlackPercent: 1 },
    });
    expect(codes(decision)).toEqual({ b: RejectionCode.WeekAboveThreshold });
  });

  it("given candidates without a reading, with a stale vault copy, with 3% headroom, reserved, the same real account and a policy refusal, when it waits, then each gets its own code", () => {
    // Given
    const reservation: Reservation = {
      accountId: "reserved",
      holder: "user",
      reason: "test",
      expiresAt: at(HOUR),
    };
    // When
    const decision = decideWith(
      ACTIVE_BLOCKED,
      [
        { id: "unmeasured", win: null },
        { id: "obsolete", win: CALM, obsolete: true },
        { id: "thin", win: { five: 99.5, fiveReset: at(3 * HOUR), week: 20, weekReset: FAR_WEEK } },
        { id: "reserved", win: CALM },
        { id: "twin", win: CALM, hash: hashFor("a") },
        { id: "private", win: CALM, personal: true },
      ],
      { reservations: [reservation], folders: ["/home/fake/work/app"] },
    );
    // Then
    expect(codes(decision)).toEqual({
      unmeasured: RejectionCode.NotMeasured,
      obsolete: RejectionCode.VaultObsolete,
      thin: RejectionCode.BelowMinSlack,
      reserved: RejectionCode.Reserved,
      twin: RejectionCode.SameRealAccount,
      private: RejectionCode.FolderPolicy,
    });
    expect(decision.action).toBe(UnattendedAction.Wait);
  });

  it("given a destination with a short runway under heavy load, when it swaps to the longer one, then the short one is rejected as projected-short-runway", () => {
    // Given: a rising small account and two destinations, the Pro-like one cannot last
    const decision = decideCapacity({
      active: "a",
      accounts: [
        { id: "a", plan: "pro", win: { five: 91, fiveReset: at(HOUR), week: 30, weekReset: FAR_WEEK } },
        { id: "small", plan: "pro", win: { five: 20, fiveReset: at(HOUR), week: 5, weekReset: FAR_WEEK } },
        {
          id: "large",
          plan: "max",
          win: { five: 40, fiveReset: at(3 * HOUR), week: 30, weekReset: FAR_WEEK },
        },
      ],
      history: risingHistory(91, 6, 10, at(HOUR), FAR_WEEK, 30),
      lastSwapMinutesAgo: 60,
    });
    // Then
    expect(decision.to).toBe("large");
    expect(codes(decision)).toEqual({ small: RejectionCode.ProjectedShortRunway });
  });

  it("given two eligible destinations, when it swaps, then the one that ranked lower is listed as lower-ranked", () => {
    const decision = decideWith(ACTIVE_HIGH, [
      { id: "first", win: CALM },
      { id: "second", win: { five: 30, fiveReset: at(3 * HOUR), week: 30, weekReset: FAR_WEEK } },
    ]);
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(Object.values(codes(decision))).toEqual([RejectionCode.LowerRanked]);
    expect(decision.rejected.find((entry) => entry.accountId === decision.to)).toBeUndefined();
  });
});

describe("the run records the rejected accounts", () => {
  it("given every account blocked, when a run waits, then the auto.decision event carries rejected and the log line names why", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enableWaiting(lab, commands);
    const epoch = Math.round(lab.clock.now().getTime() / 1000);
    await seedUsage(lab, "a", 100, undefined, epoch + 3600);
    await seedUsage(lab, "b", 100, undefined, epoch + 600);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ action: "wait" });
    expect(decision?.rejected).toEqual([
      { accountId: "b", reason: expect.stringMatching(/^blocked-until 20\d\d-/) },
    ]);
    expect(run.out.join("\n")).toContain("Not chosen: b (blocked until");
  });
});
