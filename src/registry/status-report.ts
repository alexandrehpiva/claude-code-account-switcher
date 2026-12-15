import type { EffectiveSlack } from "../auto/effective-slack.js";
import type { AccountClass, AccountId, AccountRecord, Reservation, UsageSample } from "../core/types.js";
import {
  type AccountView,
  type IdentityIssue,
  SlotRole,
  type SlotSummary,
  type VaultInfo,
} from "../integration/slot-model.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { blockState, effectivePercent, headroomPercent } from "../meter/usage-math.js";
import { MeterOrigin, type MeterReading } from "../meter/usage-meter.js";
import { groupDuplicates } from "./duplicates.js";
import type { DuplicateGroup } from "./schema.js";

export const AccountState = {
  Available: "available",
  Blocked: "blocked",
  Unmeasured: "unmeasured",
  NoLogin: "no-login",
  /** The folder is logged in as another real account than the registered one: not measured, never a candidate. */
  IdentityMismatch: "identity-mismatch",
} as const;
export type AccountState = (typeof AccountState)[keyof typeof AccountState];

/** Stable format of `cca status --json` (version 1). No field carries a secret, UUID or full email. */
export interface StatusReport {
  readonly version: 1;
  readonly generatedAt: string;
  readonly live: boolean;
  readonly accounts: readonly StatusAccount[];
  readonly duplicateGroups: readonly DuplicateGroup[];
  /** Default slot and vault summary. null when the caller did not provide the vault state. */
  readonly slot: SlotSummary | null;
}

export interface StatusAccount {
  readonly id: AccountId;
  readonly label: string;
  readonly class: AccountClass;
  readonly configDir: string | null;
  readonly orgName: string | null;
  readonly emailMasked: string | null;
  readonly accountHash: string | null;
  /** Ids of the other accounts that are the same real account. */
  readonly sameRealAccountAs: readonly AccountId[];
  readonly state: AccountState;
  readonly usage: {
    readonly measured: boolean;
    readonly origin: MeterOrigin;
    readonly source: UsageSample["source"];
    readonly measuredAt: string;
    readonly fiveHourPercent: number | null;
    readonly fiveHourResetsAt: string | null;
    readonly weeklyPercent: number | null;
    readonly weeklyResetsAt: string | null;
    readonly blocked: boolean;
    readonly blockedUntil: string | null;
    readonly headroomPercent: number | null;
    /**
     * What the account can still spend before the automatic swap would leave it: the same effective headroom that
     * ranks destinations (`percent` of the window that binds, `points` in 5 h points, which window binds). Added;
     * null when the account has no measurement or the caller did not provide it.
     */
    readonly effectiveSlack: EffectiveSlackView | null;
  };
  readonly reservation: Reservation | null;
  readonly failures: readonly string[];
  /** Where the account lives: role in the dynamic slot, whether it is in the slot now, and its vault state. */
  readonly slotRole: SlotRole;
  readonly inSlot: boolean;
  readonly vault: VaultInfo | null;
  /** Text explaining why the account cannot be opened now without swapping the slot; null when it can. */
  readonly blockedReason: string | null;
  /** Set when the folder is logged in as another account than the registered one (added; absent contract fields unchanged). */
  readonly identityIssue: IdentityIssue | null;
  /** The owner turned automatic swapping off for this account (`account set-auto-swap <id> off`): never an automatic destination. */
  readonly excludedFromAuto: boolean;
}

export interface EffectiveSlackView {
  readonly percent: number;
  readonly points: number;
  readonly bottleneck: EffectiveSlack["bottleneck"];
}

export interface StatusInput {
  /** Effective headroom per account (computed by the caller with the automatic swap parameters). Absent = not reported. */
  readonly effectiveSlack?: ReadonlyMap<AccountId, EffectiveSlack | null>;
  readonly accounts: readonly AccountRecord[];
  readonly readings: readonly MeterReading[];
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly live: boolean;
  /** Accounts with their role in the dynamic slot (comes from the vault state). Without this, the report has no slot information. */
  readonly views?: readonly AccountView[];
  readonly slot?: SlotSummary;
  /** Ids the owner excluded from automatic swaps (`auto-modes.json`); absent = none. */
  readonly excludedAccounts?: readonly AccountId[];
}

export function buildStatusReport(input: StatusInput): StatusReport {
  const duplicateGroups = groupDuplicates(input.accounts);
  const accounts = input.accounts.map((account): StatusAccount => {
    const reading = input.readings.find((candidate) => candidate.accountId === account.id);
    const sample = reading?.sample;
    const block = sample ? blockState(sample, input.now) : { blocked: false, until: null };
    const measured = reading?.measured ?? false;
    const group = duplicateGroups.find((candidate) => candidate.accountIds.includes(account.id));
    const view = input.views?.find((candidate) => candidate.account.id === account.id);
    const identityIssue = view?.identityIssue ?? null;
    const state: AccountState =
      identityIssue !== null
        ? AccountState.IdentityMismatch
        : account.accountHash === null
          ? AccountState.NoLogin
          : block.blocked
            ? AccountState.Blocked
            : measured
              ? AccountState.Available
              : AccountState.Unmeasured;
    return {
      id: account.id,
      label: account.label,
      class: account.class,
      configDir: account.configDir,
      orgName: account.orgName,
      emailMasked: account.emailMasked,
      accountHash: account.accountHash,
      sameRealAccountAs: group ? group.accountIds.filter((id) => id !== account.id) : [],
      state,
      usage: {
        measured,
        origin: reading?.origin ?? MeterOrigin.None,
        source: sample?.source ?? "fixture",
        measuredAt: sample?.measuredAt ?? input.now.toISOString(),
        fiveHourPercent: sample?.fiveHourPercent ?? null,
        fiveHourResetsAt: sample?.fiveHourResetsAt ?? null,
        weeklyPercent: sample?.weeklyPercent ?? null,
        weeklyResetsAt: sample?.weeklyResetsAt ?? null,
        blocked: block.blocked,
        blockedUntil: block.until?.toISOString() ?? null,
        headroomPercent: sample && measured ? headroomPercent(sample, input.now) : null,
        effectiveSlack: slackViewOf(measured ? input.effectiveSlack?.get(account.id) : null),
      },
      reservation: reservationOf(account, input),
      failures: reading?.failures ?? [],
      slotRole: view?.role ?? (account.configDir === null ? SlotRole.Assumed : SlotRole.Folder),
      inSlot: view?.inSlot ?? false,
      vault: view?.vault ?? null,
      blockedReason: view?.blockedReason ?? null,
      identityIssue,
      excludedFromAuto: input.excludedAccounts?.includes(account.id) ?? false,
    };
  });
  return {
    version: 1,
    generatedAt: input.now.toISOString(),
    live: input.live,
    accounts,
    duplicateGroups,
    slot: input.slot ?? null,
  };
}

function slackViewOf(slack: EffectiveSlack | null | undefined): EffectiveSlackView | null {
  return slack == null
    ? null
    : { percent: slack.slackPercent, points: slack.points, bottleneck: slack.bottleneck };
}

function reservationOf(account: AccountRecord, input: StatusInput): Reservation | null {
  return (
    input.reservations.find(
      (reservation) =>
        Date.parse(reservation.expiresAt) > input.now.getTime() &&
        input.accounts.some(
          (other) =>
            other.id === reservation.accountId &&
            (other.id === account.id ||
              (account.accountHash !== null && other.accountHash === account.accountHash)),
        ),
    ) ?? null
  );
}

export function renderStatusHuman(report: StatusReport, timeZone: string = DEFAULT_TIME_ZONE): string {
  if (report.accounts.length === 0) {
    return "No accounts registered yet. Run `cca discover --save` to register your accounts.";
  }
  const now = new Date(report.generatedAt);
  const realCount = new Set(report.accounts.map((account) => account.accountHash ?? `id:${account.id}`)).size;
  const lines = [`Claude Code accounts: ${report.accounts.length} (${realCount} real accounts)`, ""];
  lines.push(...describeSlot(report));
  for (const account of report.accounts) {
    const identity = [account.orgName, account.class === "work" ? "work" : "personal", account.emailMasked]
      .filter((part): part is string => part !== null)
      .join(" · ");
    lines.push(`${account.id} · ${identity}`);
    lines.push(`  ${describeUsage(account, now, timeZone)}`);
    const where = describeWhere(account);
    if (where !== null) lines.push(`  ${where}`);
    if (account.reservation) {
      lines.push(
        `  Reserved by ${account.reservation.holder} until ${formatInstant(account.reservation.expiresAt, timeZone)}.`,
      );
    }
    for (const failure of account.failures) lines.push(`  Source failed (${failure}).`);
    if (account.state === AccountState.Unmeasured && !report.live && account.failures.length === 0) {
      lines.push("  To measure now, run `cca status --live`.");
    }
  }
  for (const group of report.duplicateGroups) {
    lines.push(
      "",
      `Note: ${group.accountIds.join(", ")} are the same real account (${group.accountHash}); they count once.`,
    );
  }
  return lines.join("\n");
}

function describeUsage(account: StatusAccount, now: Date, timeZone: string): string {
  if (account.state === AccountState.NoLogin) return "Not logged in in this folder.";
  if (account.state === AccountState.IdentityMismatch) {
    return `Not eligible: ${account.identityIssue?.reason ?? "the folder is logged in as another account"}. Log into the folder again with the right account; it is accepted again on the next measurement.`;
  }
  if (account.state === AccountState.Unmeasured) return "Usage not measured right now.";
  const usage = account.usage;
  const window = (name: string, percent: number | null, resetsAt: string | null): string | null => {
    const effective = effectivePercent(percent, resetsAt, now);
    if (effective === null) return null;
    const comes =
      resetsAt !== null && Date.parse(resetsAt) > now.getTime()
        ? `, resets ${formatInstant(resetsAt, timeZone)}`
        : "";
    return `${name}: ${Math.round(effective)}% used${comes}`;
  };
  const parts = [
    window("5 h window", usage.fiveHourPercent, usage.fiveHourResetsAt),
    window("Week", usage.weeklyPercent, usage.weeklyResetsAt),
  ].filter((part): part is string => part !== null);
  const head =
    account.state === AccountState.Blocked
      ? usage.blockedUntil
        ? `Blocked until ${formatInstant(usage.blockedUntil, timeZone)}.`
        : "Blocked, with no known time of return."
      : usage.headroomPercent !== null
        ? `Headroom: ${Math.round(usage.headroomPercent)}%.`
        : "";
  return [head, ...parts.map((part) => `${part}.`)].filter((part) => part !== "").join(" ");
}

/** Header for the default slot and the vault. Empty when there is no vault state at all. */
function describeSlot(report: StatusReport): string[] {
  const slot = report.slot;
  if (slot === null) return [];
  const inVault = slot.activeAccountId === null ? slot.parkedIds : [slot.activeAccountId, ...slot.parkedIds];
  if (inVault.length === 0) return [];
  const lines: string[] = [];
  if (slot.activeAccountId === null) {
    lines.push("Default slot: the vault does not know who is in it (no active account recorded).");
  } else {
    const label =
      slot.activeLabel !== null && slot.activeLabel !== slot.activeAccountId ? ` (${slot.activeLabel})` : "";
    lines.push(`Default slot: the active account is now ${slot.activeAccountId}${label}.`);
  }
  if (slot.parkedIds.length > 0) lines.push(`Stored in the vault: ${slot.parkedIds.join(", ")}.`);
  if (slot.vaultOnlyIds.length > 0) {
    lines.push(
      `In the vault but not in the registry: ${slot.vaultOnlyIds.join(", ")} (run \`cca vault import\` again to register them).`,
    );
  }
  lines.push("");
  return lines;
}

function describeWhere(account: StatusAccount): string | null {
  if (account.inSlot) {
    return account.vault?.copyObsolete === true
      ? "Active in the default slot now (the vault copy is only a backup)."
      : "Active in the default slot now.";
  }
  if (account.slotRole === SlotRole.Parked) return "Stored in the vault (not in the default slot).";
  if (account.slotRole === SlotRole.Stale) return account.blockedReason;
  return account.vault !== null ? "In the vault." : null;
}
