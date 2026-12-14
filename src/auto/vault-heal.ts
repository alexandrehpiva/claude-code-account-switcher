// Heals a vault copy that went stale while the account's own folder holds a valid, measured login (see
// docs/SMART-SWAP.md, "Stale vault copies"). The account is free, the folder proves it, and only the copy is old:
// refreshing the copy from the folder is what a person would do by hand, and doing it only when it is needed keeps
// the two holders of the same token apart for as long as possible.
import type { AccountId, UsageSample } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { bothWindowsMeasured, headroomPercent } from "../meter/usage-math.js";
import { SourceKind, VaultState } from "../swap/constants.js";
import type { AutoConfig } from "./auto-config.js";

/** The active account is this many points below the threshold (or above) when a stale copy starts to matter. */
export const HEAL_LEAD_PERCENT = 15;

export interface HealCandidate {
  readonly accountId: AccountId;
  readonly configDir: string;
  readonly label: string | null;
  readonly headroom: number;
}

/**
 * Parked accounts whose vault copy is stale but whose own folder is logged in as the same account, with both windows
 * measured and real headroom: what a swap could use if only the copy were fresh.
 */
export function healCandidates(
  views: readonly AccountView[],
  usage: ReadonlyMap<AccountId, UsageSample>,
  liveHashes: ReadonlyMap<AccountId, string>,
  config: Pick<AutoConfig, "minCandidateSlackPercent" | "emergencySlackPercent">,
  now: Date,
): HealCandidate[] {
  const floor = Math.min(config.minCandidateSlackPercent, config.emergencySlackPercent);
  return views.flatMap((view): HealCandidate[] => {
    const { account, vault } = view;
    if (vault === null || vault.state !== VaultState.Parked || !vault.copyObsolete) return [];
    if (account.configDir === null || view.identityIssue !== null || account.accountHash === null) return [];
    if (liveHashes.get(account.id) !== account.accountHash) return [];
    const sample = usage.get(account.id);
    if (sample === undefined || !bothWindowsMeasured(sample) || sample.blocked) return [];
    const headroom = headroomPercent(sample, now);
    if (headroom === null || headroom < floor) return [];
    return [{ accountId: account.id, configDir: account.configDir, label: account.label, headroom }];
  });
}

/** Does the situation call for healing now: the active account is close to its exit, or could not be measured. */
export function healIsNeeded(
  activeWorstPercent: number | null,
  config: Pick<AutoConfig, "thresholdPercent">,
): boolean {
  return activeWorstPercent === null || activeWorstPercent >= config.thresholdPercent - HEAL_LEAD_PERCENT;
}

/** The import source of a folder account. */
export function folderSource(configDir: string): {
  readonly kind: typeof SourceKind.Folder;
  readonly path: string;
} {
  return { kind: SourceKind.Folder, path: configDir };
}
