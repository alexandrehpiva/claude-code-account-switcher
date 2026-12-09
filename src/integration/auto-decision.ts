import { type AutoConfig, defaultAutoConfig } from "../auto/auto-config.js";
import {
  compareDestinations,
  describeDestination,
  describeLeave,
  describeStay,
  destinationOf,
  pickDestination,
  planExit,
} from "../auto/smart-swap.js";
import { WorstWindow, worstUsage } from "../auto/unattended-decision.js";
import type { AccountId, ClockPort, Reservation, UsageSample } from "../core/types.js";
import { DEFAULT_TIME_ZONE, formatInstantPt } from "../meter/time.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import { chooseAccount, Urgency } from "../policy/choose.js";
import type { Policy } from "../policy/schema.js";
import type { AccountView } from "./slot-model.js";

/** Limiar padrão: troca quando a janela de 5 h passar disto (em %) ou a conta estiver bloqueada. */
export const DEFAULT_SWITCH_THRESHOLD_PERCENT = 90;
const FULL_PERCENT = 100;

export const AutoAction = { Keep: "keep", Swap: "swap", Undecided: "undecided" } as const;
export type AutoAction = (typeof AutoAction)[keyof typeof AutoAction];

export const AutoReason = {
  /** O cofre não tem conta ativa no slot: não há de onde sair. */
  NoActiveAccount: "no-active-account",
  /** A conta ativa não foi medida: não troco às cegas. */
  ActiveNotMeasured: "active-not-measured",
  ActiveWithinLimit: "active-within-limit",
  /** Outro titular reservou a conta ativa: trocar o slot a tiraria dele. */
  ActiveReserved: "active-reserved",
  /** A ativa passou do limiar mas nenhuma candidata permitida tem folga. */
  NoCandidate: "no-candidate",
  ActiveOverThreshold: "active-over-threshold",
  ActiveBlocked: "active-blocked",
  /** Acima do limiar, mas o reset da janela que prende a ativa está perto: segue nela até perto do limite. */
  StayNearReset: "stay-near-reset",
} as const;
export type AutoReason = (typeof AutoReason)[keyof typeof AutoReason];

export interface AutoInput {
  readonly folder: string;
  readonly thresholdPercent: number;
  readonly views: readonly AccountView[];
  /** Conta ativa no slot segundo o cofre. */
  readonly activeAccountId: AccountId | null;
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly clock: ClockPort;
  readonly userHome: string;
  /** Quem decide; uma reserva do próprio titular não conta contra ele. */
  readonly holder?: string;
  readonly timeZone?: string;
}

export interface AutoDecision {
  readonly action: AutoAction;
  readonly reason: AutoReason;
  readonly from: AccountId | null;
  /** Conta de destino quando `action` = swap. */
  readonly to: AccountId | null;
  readonly fiveHourPercent: number | null;
  readonly blocked: boolean;
  readonly thresholdPercent: number;
  /** Frase em português explicando a decisão. */
  readonly message: string;
  /** Candidatas que ficaram de fora, com o motivo (texto em português). */
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
}

/**
 * Decide se a conta ativa no slot deve ser trocada. Pura (sem disco, sem relógio próprio).
 * Usa o mesmo plano de saída e a mesma ordem de destino da troca automática (ADR docs/TROCA-INTELIGENTE.md):
 * a pior janela (5 h ou semana) da ativa chegando ao limiar (>=) com o reset longe, ou ao teto com o reset
 * perto, ou a ativa bloqueada. Sem histórico não há projeção; sem colheita (isso é do job). A candidata é a que a
 * `chooseAccount` devolve (cofre, política da pasta, reserva, bloqueio); a ordem é por nível e folga que expira antes.
 */
export function decideAuto(input: AutoInput): AutoDecision {
  const now = input.clock.now();
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const base = {
    from: input.activeAccountId,
    to: null,
    thresholdPercent: input.thresholdPercent,
    excluded: [],
  };
  const activeView = input.views.find((view) => view.account.id === input.activeAccountId);
  if (input.activeAccountId === null || activeView === undefined) {
    return {
      ...base,
      action: AutoAction.Undecided,
      reason: AutoReason.NoActiveAccount,
      fiveHourPercent: null,
      blocked: false,
      message:
        "Não sei qual conta está ativa no slot padrão (o cofre não tem conta ativa registrada). Guarde a do slot com `cca vault import <id> --from slot`.",
    };
  }
  const sample = input.usage.get(input.activeAccountId);
  const block = sample ? blockState(sample, now) : { blocked: false, until: null };
  const fivePercent = sample ? effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now) : null;
  const common = { ...base, fiveHourPercent: fivePercent, blocked: block.blocked };
  const worst = worstUsage(sample, now);
  const params: AutoConfig = { ...defaultAutoConfig(), thresholdPercent: input.thresholdPercent };
  const plan = sample === undefined || worst === null ? null : planExit(sample, worst, params, now, []);
  if (worst === null || plan === null) {
    return {
      ...common,
      action: AutoAction.Keep,
      reason: AutoReason.ActiveNotMeasured,
      message: `O uso da conta ativa (${input.activeAccountId}) não foi medido; não troco às cegas. Rode \`cca status --live\` e tente de novo.`,
    };
  }
  const percent = Math.round(worst.percent);
  const leaving = block.blocked || worst.percent >= plan.exitAtPercent;
  if (!leaving) {
    const stay = describeStay(plan, now, zone);
    const nearReset = worst.percent >= input.thresholdPercent;
    return {
      ...common,
      action: AutoAction.Keep,
      reason: nearReset ? AutoReason.StayNearReset : AutoReason.ActiveWithinLimit,
      message: nearReset
        ? `A conta ativa (${input.activeAccountId}) está em ${percent}% (limiar ${input.thresholdPercent}%); ${stay}; mantenho.`
        : `A conta ativa (${input.activeAccountId}) está em ${percent}%, abaixo do limiar de ${input.thresholdPercent}%; ${stay}; mantenho.`,
    };
  }
  const why = block.blocked
    ? `está bloqueada${block.until ? ` até ${formatInstantPt(block.until, zone)}` : ""}`
    : `chegou a ${percent}%; ${describeLeave(plan, now, zone)}`;
  const activeHash = activeView.account.accountHash;
  const heldBy = reservationHeldByOther(input, activeView, now);
  if (heldBy !== undefined && !block.blocked) {
    return {
      ...common,
      action: AutoAction.Keep,
      reason: AutoReason.ActiveReserved,
      message: `A conta ativa (${input.activeAccountId}) ${why}, mas está reservada por ${heldBy.holder}; trocar o slot a tiraria dele. Mantenho.`,
    };
  }

  const candidates = input.views.filter(
    (view) =>
      view.vault !== null &&
      view.account.id !== input.activeAccountId &&
      (activeHash === null || view.account.accountHash !== activeHash),
  );
  // A chooseAccount segue dona da política das pastas, da reserva e das exclusões; a ordem do destino é a mesma
  // do job (nível, folga que expira antes). Sem colheita aqui: o `cca auto` manual só decide a saída da ativa.
  const choice = chooseAccount({
    folder: input.folder,
    urgency: Urgency.Background,
    ...(input.holder === undefined ? {} : { holder: input.holder }),
    accounts: candidates.map((view) => view.account),
    usage: input.usage,
    policy: input.policy,
    reservations: input.reservations,
    now,
    userHome: input.userHome,
    timeZone: zone,
  });
  const classOf = new Map(candidates.map((view) => [view.account.id, view.account.class]));
  const responding = choice.ranking.flatMap((entry) => {
    const candidateSample = input.usage.get(entry.accountId);
    const candidateWorst = worstUsage(candidateSample, now);
    const accountClass = classOf.get(entry.accountId);
    if (candidateSample === undefined || candidateWorst === null || accountClass === undefined) return [];
    if (candidateWorst.window === WorstWindow.Blocked) return [];
    return [{ accountId: entry.accountId, accountClass, sample: candidateSample, worst: candidateWorst }];
  });
  const tooTight = responding.filter(
    (entry) => FULL_PERCENT - entry.worst.percent < params.minCandidateSlackPercent,
  );
  const ranking = responding
    .filter((entry) => !tooTight.includes(entry))
    .map((entry) =>
      destinationOf(entry.accountId, entry.accountClass, entry.sample, entry.worst, params, now),
    )
    .sort(compareDestinations(params.preferClass));
  const excluded = [
    ...choice.excluded,
    ...tooTight.map((entry) => ({
      accountId: entry.accountId,
      reason: `folga de ${Math.round(FULL_PERCENT - entry.worst.percent)}%, abaixo do mínimo de ${params.minCandidateSlackPercent}% para receber o slot`,
    })),
  ];
  const chosen = pickDestination(ranking, worst);
  const reason = block.blocked ? AutoReason.ActiveBlocked : AutoReason.ActiveOverThreshold;
  if (chosen === undefined) {
    const keepsUntilLimit = responding.length > 0;
    return {
      ...common,
      excluded,
      action: AutoAction.Keep,
      reason: AutoReason.NoCandidate,
      message: keepsUntilLimit
        ? `A conta ativa (${input.activeAccountId}) ${why}, mas nenhuma outra que ainda responde está mais leve. Sigo nela até o limite.`
        : `A conta ativa (${input.activeAccountId}) ${why}, mas nenhuma conta guardada no cofre está permitida para esta pasta e ainda responde. Mantenho.`,
    };
  }
  return {
    ...common,
    excluded,
    action: AutoAction.Swap,
    reason,
    to: chosen.accountId,
    message: `A conta ativa (${input.activeAccountId}) ${why}. ${describeDestination(chosen, now, zone, "Proponho trocar o slot para")}.`,
  };
}

function reservationHeldByOther(input: AutoInput, active: AccountView, now: Date): Reservation | undefined {
  return input.reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > now.getTime() &&
      reservation.holder !== input.holder &&
      input.views.some(
        (view) =>
          view.account.id === reservation.accountId &&
          (view.account.id === active.account.id ||
            (active.account.accountHash !== null && view.account.accountHash === active.account.accountHash)),
      ),
  );
}
