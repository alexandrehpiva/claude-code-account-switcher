// What `cca priority status --json` says (docs/APP-PROTOCOL.md, "Priority"), also used by the `priority` field of
// `auto status`. Read-only: it never measures, never swaps, never writes.
import { join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, UsageSample } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import type { AccountView } from "../integration/slot-model.js";
import { UsageCache } from "../meter/usage-cache.js";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig, effectiveAutoConfig } from "./auto-config.js";
import { labelOf } from "./messages.js";
import { readAutoModes } from "./modes-store.js";
import { type ExpiringElsewhere, expiringElsewhere } from "./priority-decision.js";
import {
  PRIORITY_FILE_VERSION,
  type PriorityLastEnd,
  type PriorityState,
  PriorityStore,
  type PriorityWaiting,
} from "./priority-store.js";
import type { WeekExpiryFlag } from "./week-expiry.js";

const MS_PER_SECOND = 1000;
/** The usage cache is read with no age limit: the unattended run is what refreshes it. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER;

export interface PriorityStatusEntry {
  readonly accountId: AccountId;
  readonly label: string;
  readonly startedAt: string;
  readonly until: string;
  readonly remainingSeconds: number;
  readonly stopAtPercent: number;
  readonly phase: string;
  readonly phaseSince: string;
  readonly waiting: PriorityWaiting | null;
  readonly relayingTo: AccountId | null;
  readonly returnAt: string | null;
  readonly origin: string;
}

export type PriorityStatus = {
  readonly version: typeof PRIORITY_FILE_VERSION;
  readonly active: boolean;
  /** true (only then present) = the deadline has passed and the monitor has not ended it yet: not in force. */
  readonly expired?: true;
  readonly priority: PriorityStatusEntry | null;
  readonly lastEnd: PriorityLastEnd | null;
  readonly expiringElsewhere: ExpiringElsewhere | null;
};

export interface PriorityStatusInput {
  readonly priority: PriorityState | null;
  readonly lastEnd: PriorityLastEnd | null;
  readonly views: readonly AccountView[];
  readonly now: Date;
  readonly expiringElsewhere: ExpiringElsewhere | null;
}

/** The deadline has passed: the file stays as it is until the monitor ends it and records `lastEnd`. */
function hasExpired(priority: PriorityState, now: Date): boolean {
  return Date.parse(priority.until) <= now.getTime();
}

/** Pure: the answer of `priority status --json` from what was read. A priority past its deadline is not active. */
export function statusOf(input: PriorityStatusInput): PriorityStatus {
  const { priority, now } = input;
  const expired = priority !== null && hasExpired(priority, now);
  const entry: PriorityStatusEntry | null =
    priority === null
      ? null
      : {
          accountId: priority.accountId,
          label: labelOf(input.views, priority.accountId),
          startedAt: priority.startedAt,
          until: priority.until,
          remainingSeconds: Math.max(
            0,
            Math.floor((Date.parse(priority.until) - now.getTime()) / MS_PER_SECOND),
          ),
          stopAtPercent: priority.stopAtPercent,
          phase: priority.phase,
          phaseSince: priority.phaseSince,
          waiting: priority.waiting,
          relayingTo: priority.relayingTo,
          returnAt: priority.returnAt,
          origin: priority.origin,
        };
  return {
    version: PRIORITY_FILE_VERSION,
    active: entry !== null && !expired,
    ...(expired ? { expired: true as const } : {}),
    priority: entry,
    lastEnd: input.lastEnd,
    expiringElsewhere: entry === null || expired ? null : input.expiringElsewhere,
  };
}

async function configOf(paths: CcaPaths): Promise<AutoConfig & WeekExpiryFlag> {
  // The switch "use the week that is about to expire" lives in auto-modes.json: off, no week is "about to expire".
  const weekExpiryEnabled = (await readAutoModes(paths)).modes.weekExpiryEnabled;
  try {
    return {
      ...effectiveAutoConfig(await new AutoConfigStore(paths.autoConfigFile).load()),
      weekExpiryEnabled,
    };
  } catch {
    return { ...defaultAutoConfig(), weekExpiryEnabled };
  }
}

/**
 * Reads the priority, how the last one ended and the account whose week is about to expire, from the state `cca`
 * already keeps. A priority file that is not valid reads as no priority.
 */
export async function priorityStatus(deps: {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
}): Promise<PriorityStatus> {
  const { paths, clock } = deps;
  const store = new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
  const { priority } = await store.load();
  const lastEnd = await store.lastEnd();
  const now = clock.now();
  if (priority === null || hasExpired(priority, now)) {
    return statusOf({ priority, lastEnd, views: [], now, expiringElsewhere: null });
  }
  const snapshot = await new AccountSource(paths).load();
  let usage = new Map<AccountId, UsageSample>();
  try {
    usage = new Map(await new UsageCache(join(paths.home, "usage-cache.json"), clock, ANY_AGE_MS).fresh());
  } catch {
    // Without a reading nothing is said about another account's week.
  }
  return statusOf({
    priority,
    lastEnd,
    views: snapshot.views,
    now,
    expiringElsewhere: expiringElsewhere(
      { views: snapshot.views, usage, config: await configOf(paths), now },
      priority.accountId,
    ),
  });
}
