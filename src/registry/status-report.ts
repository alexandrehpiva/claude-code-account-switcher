import type { AccountClass, AccountId, AccountRecord, Reservation, UsageSample } from "../core/types.js";
import { type AccountView, SlotRole, type SlotSummary, type VaultInfo } from "../integration/slot-model.js";
import { DEFAULT_TIME_ZONE, formatInstantPt } from "../meter/time.js";
import { blockState, effectivePercent, headroomPercent } from "../meter/usage-math.js";
import { MeterOrigin, type MeterReading } from "../meter/usage-meter.js";
import { groupDuplicates } from "./duplicates.js";
import type { DuplicateGroup } from "./schema.js";

export const AccountState = {
  Available: "available",
  Blocked: "blocked",
  Unmeasured: "unmeasured",
  NoLogin: "no-login",
} as const;
export type AccountState = (typeof AccountState)[keyof typeof AccountState];

/** Formato estável do `cca status --json` (versão 1). Nenhum campo carrega segredo, UUID ou e-mail completo. */
export interface StatusReport {
  readonly version: 1;
  readonly generatedAt: string;
  readonly live: boolean;
  readonly accounts: readonly StatusAccount[];
  readonly duplicateGroups: readonly DuplicateGroup[];
  /** Slot padrão e cofre (acrescentado na onda 4). null quando o chamador não informou o estado do cofre. */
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
  /** Ids das outras contas que são a mesma conta real. */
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
  };
  readonly reservation: Reservation | null;
  readonly failures: readonly string[];
  /** Onde a conta vive: papel no slot dinâmico, se está no slot agora e o estado no cofre (acrescentado na onda 4). */
  readonly slotRole: SlotRole;
  readonly inSlot: boolean;
  readonly vault: VaultInfo | null;
  /** Texto do porquê a conta não abre agora sem trocar o slot; null quando abre. */
  readonly blockedReason: string | null;
}

export interface StatusInput {
  readonly accounts: readonly AccountRecord[];
  readonly readings: readonly MeterReading[];
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly live: boolean;
  /** Contas com o papel no slot dinâmico (vem do estado do cofre). Sem isto o relatório é o da onda 1. */
  readonly views?: readonly AccountView[];
  readonly slot?: SlotSummary;
}

export function buildStatusReport(input: StatusInput): StatusReport {
  const duplicateGroups = groupDuplicates(input.accounts);
  const accounts = input.accounts.map((account): StatusAccount => {
    const reading = input.readings.find((candidate) => candidate.accountId === account.id);
    const sample = reading?.sample;
    const block = sample ? blockState(sample, input.now) : { blocked: false, until: null };
    const measured = reading?.measured ?? false;
    const state: AccountState =
      account.accountHash === null
        ? AccountState.NoLogin
        : block.blocked
          ? AccountState.Blocked
          : measured
            ? AccountState.Available
            : AccountState.Unmeasured;
    const group = duplicateGroups.find((candidate) => candidate.accountIds.includes(account.id));
    const view = input.views?.find((candidate) => candidate.account.id === account.id);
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
      },
      reservation: reservationOf(account, input),
      failures: reading?.failures ?? [],
      slotRole: view?.role ?? (account.configDir === null ? SlotRole.Assumed : SlotRole.Folder),
      inSlot: view?.inSlot ?? false,
      vault: view?.vault ?? null,
      blockedReason: view?.blockedReason ?? null,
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
    return "Nenhuma conta registrada ainda. Rode `cca discover --save` para registrar as contas.";
  }
  const now = new Date(report.generatedAt);
  const realCount = new Set(report.accounts.map((account) => account.accountHash ?? `id:${account.id}`)).size;
  const lines = [`Contas do Claude Code: ${report.accounts.length} (${realCount} contas reais)`, ""];
  lines.push(...describeSlot(report));
  for (const account of report.accounts) {
    const identity = [account.orgName, account.class === "work" ? "trabalho" : "pessoal", account.emailMasked]
      .filter((part): part is string => part !== null)
      .join(" · ");
    lines.push(`${account.id} · ${identity}`);
    lines.push(`  ${describeUsage(account, now, timeZone)}`);
    const where = describeWhere(account);
    if (where !== null) lines.push(`  ${where}`);
    if (account.reservation) {
      lines.push(
        `  Reservada por ${account.reservation.holder} até ${formatInstantPt(account.reservation.expiresAt, timeZone)}.`,
      );
    }
    for (const failure of account.failures) lines.push(`  Fonte com falha (${failure}).`);
    if (account.state === AccountState.Unmeasured && !report.live && account.failures.length === 0) {
      lines.push("  Para medir agora, rode `cca status --live`.");
    }
  }
  for (const group of report.duplicateGroups) {
    lines.push(
      "",
      `Atenção: ${group.accountIds.join(", ")} são a mesma conta real (${group.accountHash}); contam uma vez só.`,
    );
  }
  return lines.join("\n");
}

function describeUsage(account: StatusAccount, now: Date, timeZone: string): string {
  if (account.state === AccountState.NoLogin) return "Sem login nesta pasta.";
  if (account.state === AccountState.Unmeasured) return "Uso não medido agora.";
  const usage = account.usage;
  const window = (name: string, percent: number | null, resetsAt: string | null): string | null => {
    const effective = effectivePercent(percent, resetsAt, now);
    if (effective === null) return null;
    const comes =
      resetsAt !== null && Date.parse(resetsAt) > now.getTime()
        ? `, volta ${formatInstantPt(resetsAt, timeZone)}`
        : "";
    return `${name}: ${Math.round(effective)}% usado${comes}`;
  };
  const parts = [
    window("Janela de 5 h", usage.fiveHourPercent, usage.fiveHourResetsAt),
    window("Semana", usage.weeklyPercent, usage.weeklyResetsAt),
  ].filter((part): part is string => part !== null);
  const head =
    account.state === AccountState.Blocked
      ? usage.blockedUntil
        ? `Bloqueada até ${formatInstantPt(usage.blockedUntil, timeZone)}.`
        : "Bloqueada, sem horário de volta conhecido."
      : usage.headroomPercent !== null
        ? `Folga de ${Math.round(usage.headroomPercent)}%.`
        : "";
  return [head, ...parts.map((part) => `${part}.`)].filter((part) => part !== "").join(" ");
}

/** Cabeçalho do slot padrão e do cofre. Vazio quando não há estado de cofre nenhum (comportamento da onda 1). */
function describeSlot(report: StatusReport): string[] {
  const slot = report.slot;
  if (slot === null) return [];
  const inVault = slot.activeAccountId === null ? slot.parkedIds : [slot.activeAccountId, ...slot.parkedIds];
  if (inVault.length === 0) return [];
  const lines: string[] = [];
  if (slot.activeAccountId === null) {
    lines.push("Slot padrão: o cofre não sabe quem está nele (nenhuma conta ativa registrada).");
  } else {
    const label =
      slot.activeLabel !== null && slot.activeLabel !== slot.activeAccountId ? ` (${slot.activeLabel})` : "";
    lines.push(`Slot padrão: conta ativa agora é ${slot.activeAccountId}${label}.`);
  }
  if (slot.parkedIds.length > 0) lines.push(`Guardadas no cofre: ${slot.parkedIds.join(", ")}.`);
  if (slot.vaultOnlyIds.length > 0) {
    lines.push(
      `No cofre mas fora do registro: ${slot.vaultOnlyIds.join(", ")} (rode \`cca vault import\` de novo para registrar).`,
    );
  }
  lines.push("");
  return lines;
}

function describeWhere(account: StatusAccount): string | null {
  if (account.inSlot) {
    return account.vault?.copyObsolete === true
      ? "Ativa no slot padrão agora (a cópia do cofre é só backup)."
      : "Ativa no slot padrão agora.";
  }
  if (account.slotRole === SlotRole.Parked) return "Guardada no cofre (não está no slot padrão).";
  if (account.slotRole === SlotRole.Stale) return account.blockedReason;
  return account.vault !== null ? "No cofre." : null;
}
