// Audit: when can an account overflow while another one has real headroom? One scenario per hypothesis.
import { describe, expect, it } from "vitest";
import { type AutoConfig, autoConfigSchema } from "../src/auto/auto-config.js";
import { decideUnattended, UnattendedAction, UnattendedReason } from "../src/auto/unattended-decision.js";
import type { AccountRecord, Reservation, UsageSample } from "../src/core/types.js";
import { buildAccountViews } from "../src/integration/slot-model.js";
import { type Policy, PROPOSED_POLICY } from "../src/policy/schema.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState } from "../src/swap/state-store.js";
import { risingHistory } from "./auto-capacity-support.js";
import {
  at,
  DAY,
  FAR,
  HOUR,
  MIN,
  NOW,
  NOW_MS,
  OTHER_FAR,
  sample,
  type Win,
} from "./auto-decision-support.js";
import { account, hashFor } from "./integration-support.js";

interface Spec {
  readonly active: Win;
  readonly other?: Win | null;
  readonly otherClass?: "work" | "personal";
  readonly reservations?: readonly Reservation[];
  readonly folders?: readonly string[];
  readonly foldersUnknown?: boolean;
  readonly policy?: Policy;
  readonly history?: readonly UsageSample[];
  readonly otherHistory?: readonly UsageSample[];
  readonly otherObsolete?: boolean;
  readonly config?: Partial<AutoConfig>;
  readonly lastSwapMinutesAgo?: number;
}

function run(spec: Spec) {
  const records: AccountRecord[] = [
    account("a", { class: "work" }),
    account("b", { class: spec.otherClass ?? "work" }),
  ];
  const entry = (
    id: string,
    state: typeof VaultState.Active | typeof VaultState.Parked,
    obsolete: boolean,
  ) => ({
    state,
    accountHash: hashFor(id),
    vaultObsolete: obsolete,
    label: null,
    source: SourceKind.Login,
    sourceFolder: null,
    updatedAt: "2026-12-07T12:00:00.000Z",
  });
  const usage = new Map<string, UsageSample>([["a", sample("a", spec.active)]]);
  if (spec.other !== null)
    usage.set("b", sample("b", spec.other ?? { five: 5, week: 10, weekReset: OTHER_FAR }));
  return decideUnattended({
    config: autoConfigSchema.parse({
      version: 1,
      enabled: true,
      unattended: true,
      authorizedBy: null,
      authorizedAt: null,
      thresholdPercent: 85,
      ...spec.config,
    }),
    views: buildAccountViews(records, {
      ...emptyState(),
      activeAccountId: "a",
      accounts: {
        a: entry("a", VaultState.Active, false),
        b: entry("b", VaultState.Parked, spec.otherObsolete === true),
      },
    }),
    activeAccountId: "a",
    usage,
    policy: spec.policy ?? PROPOSED_POLICY,
    reservations: spec.reservations ?? [],
    now: new Date(NOW),
    userHome: "/home/fake",
    folders: spec.folders ?? [],
    foldersUnknown: spec.foldersUnknown ?? false,
    timeZone: "UTC",
    lastSwapAt:
      spec.lastSwapMinutesAgo === undefined ? null : new Date(NOW_MS - spec.lastSwapMinutesAgo * MIN),
    history: new Map([
      ["a", spec.history ?? []],
      ["b", spec.otherHistory ?? []],
    ]),
  });
}

const reservedA: Reservation = {
  accountId: "a",
  holder: "other-session",
  reason: "",
  expiresAt: at(2 * HOUR),
};

describe("overflow audit: decision path", () => {
  it("given the active account reserved and at 99%, when another has real headroom, then it still leaves (the holder would be stranded at the limit)", () => {
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      reservations: [reservedA],
    });
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given the active account reserved and at 88% (over the threshold, below the ceiling), when another is free, then the reservation is still respected", () => {
    const decision = run({
      active: { five: 88, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      reservations: [reservedA],
    });
    expect(decision.reason).toBe(UnattendedReason.ActiveReserved);
  });

  it("given a 5 h reset in 20 min and 97.5%, when another is free, then it stays near the reset (by design, up to 98%)", () => {
    const decision = run({ active: { five: 97.5, fiveReset: at(20 * MIN), week: 40, weekReset: FAR } });
    expect(decision.reason).toBe(UnattendedReason.StayNearReset);
  });

  it("given a 5 h reset in 20 min and 98%, when another is free, then it leaves at the near-reset ceiling", () => {
    const decision = run({ active: { five: 98, fiveReset: at(20 * MIN), week: 40, weekReset: FAR } });
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given a 5 h reset in 20 min and a fast rise from 90%, when another is free, then the projection moves it before 100%", () => {
    const history = risingHistory(90, 1.5, 8, at(20 * MIN), FAR).map((win) => sample("a", win));
    const decision = run({
      active: { five: 90, fiveReset: at(20 * MIN), week: 40, weekReset: FAR },
      history,
    });
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given the candidate lasts only a few minutes under the load, when the active is at the threshold, then it still moves (best of a bad lot) and checks again soon", () => {
    const history = risingHistory(86, 3, 8, at(3 * HOUR), FAR).map((win) => sample("a", win));
    const decision = run({
      active: { five: 86, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      other: { five: 60, fiveReset: at(3 * HOUR), week: 10, weekReset: OTHER_FAR },
      history,
    });
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("b");
  });

  it("given a free personal account and open work folders, when the active work account is at 99%, then the folder policy keeps it out (documented, a policy decision)", () => {
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      otherClass: "personal",
      folders: ["/home/fake/work/project"],
      policy: {
        ...PROPOSED_POLICY,
        folders: [{ glob: "/home/fake/work/**", allowed: { classes: ["work"], ids: [] } }],
      } as Policy,
    });
    expect(decision.to).toBeNull();
    expect(decision.rejected.map((entry) => entry.reason)).toContain("folder-policy");
  });

  it("given the sessions' folders could not be listed, when the active work account is at 99% and only a personal one is free, then it is not chosen (documented)", () => {
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      otherClass: "personal",
      foldersUnknown: true,
    });
    expect(decision.to).toBeNull();
  });

  it("given a candidate that failed to measure this run but has a recent good measurement, when the active is at 99%, then the earlier measurement is used", () => {
    const earlier = sample("b", { five: 5, week: 10, weekReset: OTHER_FAR, measuredAt: at(-4 * MIN) });
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      other: null,
      otherHistory: [earlier],
    });
    expect(decision.to).toBe("b");
  });

  it("given a candidate whose only good measurement is two days old, when the active is at 99%, then it is not trusted blindly", () => {
    const old = sample("b", { five: 5, week: 10, weekReset: OTHER_FAR, measuredAt: at(-2 * DAY) });
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      other: null,
      otherHistory: [old],
    });
    expect(decision.to).toBeNull();
  });

  it("given a parked copy marked stale, when the active is at 99% and the account is free, then it is not chosen (documented: needs a login to refresh the copy)", () => {
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      otherObsolete: true,
    });
    expect(decision.to).toBeNull();
    expect(decision.rejected.map((entry) => entry.reason)).toContain("vault-obsolete");
  });

  it("given a candidate whose week was not measured, when the active is blocked, then it is not counted as free (documented)", () => {
    const decision = run({
      active: { five: 100, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR, blocked: true },
      other: { five: 0, fiveReset: at(3 * HOUR), week: null },
    });
    expect(decision.to).toBeNull();
  });

  it("given the swap threshold of 85% and a fast rise from 82%, when another is free, then it moves before the next reading would show 85%", () => {
    const history = risingHistory(82, 2, 8, at(3 * HOUR), FAR).map((win) => sample("a", win));
    const decision = run({
      active: { five: 82, fiveReset: at(3 * HOUR), week: 40, weekReset: FAR },
      history,
    });
    expect(decision.action).toBe(UnattendedAction.Swap);
  });

  it("given a swap 5 min ago and the active at 99%, when another is free, then the minimum interval does not hold it", () => {
    const decision = run({
      active: { five: 99, fiveReset: at(2 * HOUR), week: 40, weekReset: FAR },
      lastSwapMinutesAgo: 5,
    });
    expect(decision.action).toBe(UnattendedAction.Swap);
  });
});
