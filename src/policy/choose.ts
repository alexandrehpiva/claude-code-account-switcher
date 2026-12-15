import type { AccountId, AccountRecord, Choice, Reservation, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { blockState, headroomPercent, nextReset } from "../meter/usage-math.js";
import { checkFolderPolicy } from "./policy-engine.js";
import type { Policy } from "./schema.js";

/** `interactive` = the user is waiting (ignores another holder's reservation, with a notice); `background` = respects the reservation. */
export const Urgency = {
  Background: "background",
  Interactive: "interactive",
} as const;
export type Urgency = (typeof Urgency)[keyof typeof Urgency];
export const URGENCIES: readonly Urgency[] = Object.values(Urgency);

export interface ChooseInput {
  readonly folder: string;
  readonly urgency: Urgency;
  /** Who is asking; a reservation held by the requester itself does not count against it. */
  readonly holder?: string;
  readonly accounts: readonly AccountRecord[];
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly userHome: string;
  readonly timeZone?: string;
  /** Accounts the owner keeps out of automatic choices (`account set-auto-swap <id> off`). */
  readonly excludedAccounts?: readonly AccountId[];
}

/**
 * Chooses the account for a working folder. Pure (no disk, no clock of its own).
 * Excludes: blocked until reset, outside the policy, a duplicate of an account already considered, and reserved by
 * another holder (in `background`). Sorts by headroom (lowest usage in the tightest window) and breaks ties by the
 * nearest reset. An unmeasured account goes last, with a notice.
 */
export function chooseAccount(input: ChooseInput): Choice {
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const excluded: { accountId: AccountId; reason: string }[] = [];
  const surviving: { account: AccountRecord; notes: string[] }[] = [];

  for (const account of input.accounts) {
    if (input.excludedAccounts?.includes(account.id) === true) {
      excluded.push({
        accountId: account.id,
        reason: "The owner turned automatic swapping off for this account (excluded-by-owner).",
      });
      continue;
    }
    const verdict = checkFolderPolicy(input.policy, input.folder, account, input.userHome);
    if (!verdict.allowed) {
      excluded.push({ accountId: account.id, reason: verdict.reason });
      continue;
    }
    const sample = input.usage.get(account.id);
    const block = sample ? blockState(sample, input.now) : { blocked: false, until: null };
    if (block.blocked) {
      excluded.push({
        accountId: account.id,
        reason: block.until
          ? `Blocked by a usage limit until ${formatInstant(block.until, zone)}.`
          : "Blocked by a usage limit, with no known time of return.",
      });
      continue;
    }
    const notes: string[] = [verdict.reason];
    const reservation = reservationHeldByOther(account, input);
    if (reservation) {
      const until = formatInstant(reservation.expiresAt, zone);
      if (input.urgency === Urgency.Background) {
        excluded.push({
          accountId: account.id,
          reason: `Reserved by ${reservation.holder} until ${until} (${reservation.reason || "no reason given"}); background work waits.`,
        });
        continue;
      }
      notes.push(
        `Notice: reserved by ${reservation.holder} until ${until}; used anyway because it is urgent.`,
      );
    }
    surviving.push({ account, notes });
  }

  // The same real account in different folders counts once: the first one left stays; the others drop out.
  const seenHashes = new Map<string, AccountId>();
  const unique = surviving.filter(({ account }) => {
    if (account.accountHash === null) return true;
    const first = seenHashes.get(account.accountHash);
    if (first === undefined) {
      seenHashes.set(account.accountHash, account.id);
      return true;
    }
    excluded.push({
      accountId: account.id,
      reason: `It is the same real account as ${first}; it counts once.`,
    });
    return false;
  });

  const ranking = unique
    .map(({ account, notes }) => {
      const sample = input.usage.get(account.id);
      const headroom = sample ? headroomPercent(sample, input.now) : null;
      const reset = sample ? nextReset(sample, input.now) : null;
      const extra =
        headroom === null
          ? "Usage not measured; goes to the end of the queue."
          : `Headroom of ${Math.round(headroom)}% in the tightest window.`;
      return {
        accountId: account.id,
        score: headroom ?? 0,
        measured: headroom !== null,
        reset,
        notes: [...notes, extra],
      };
    })
    .sort(compareCandidates);

  return {
    accountId: ranking[0]?.accountId ?? null,
    ranking: ranking.map(({ accountId, score, notes }) => ({ accountId, score, notes })),
    excluded,
  };
}

/** Active reservation held by another holder, also applying to duplicate accounts (the same real account). */
function reservationHeldByOther(account: AccountRecord, input: ChooseInput): Reservation | undefined {
  const sameRealAccount = (other: AccountRecord): boolean =>
    other.id === account.id || (account.accountHash !== null && other.accountHash === account.accountHash);
  return input.reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > input.now.getTime() &&
      reservation.holder !== input.holder &&
      input.accounts.some((other) => other.id === reservation.accountId && sameRealAccount(other)),
  );
}

interface RankedCandidate {
  readonly score: number;
  readonly measured: boolean;
  readonly reset: Date | null;
}

function compareCandidates(a: RankedCandidate, b: RankedCandidate): number {
  if (a.measured !== b.measured) return a.measured ? -1 : 1;
  if (a.score !== b.score) return b.score - a.score;
  const aReset = a.reset?.getTime() ?? Number.POSITIVE_INFINITY;
  const bReset = b.reset?.getTime() ?? Number.POSITIVE_INFINITY;
  return aReset - bReset;
}
