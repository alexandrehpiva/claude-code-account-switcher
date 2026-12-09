import type { AccountClass, AccountId, Reservation, UsageSample } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { DEFAULT_TIME_ZONE, formatInstantPt } from "../meter/time.js";
import { blockState, effectivePercent } from "../meter/usage-math.js";
import { checkFolderPolicy, isPermitted } from "../policy/policy-engine.js";
import type { Policy } from "../policy/schema.js";
import { VaultState } from "../swap/constants.js";
import type { AutoConfig } from "./auto-config.js";
import {
  compareDestinations,
  describeDestination,
  describeHarvest,
  describeLeave,
  describeProjection,
  describeStay,
  destinationOf,
  expiresNotAfter,
  pickDestination,
  planExit,
  projectsOverflow,
  type SmartSwapParams,
  slackExpiresAt,
  weekHarvestable,
  weekSlackPercent,
} from "./smart-swap.js";

const FULL_PERCENT = 100;
const MS_PER_MINUTE = 60_000;

export const UnattendedAction = { Keep: "keep", Swap: "swap", Wait: "wait" } as const;
export type UnattendedAction = (typeof UnattendedAction)[keyof typeof UnattendedAction];

export const UnattendedReason = {
  NoActiveAccount: "no-active-account",
  ActiveNotMeasured: "active-not-measured",
  ActiveWithinLimit: "active-within-limit",
  ActiveReserved: "active-reserved",
  MinInterval: "min-interval",
  /** A pior janela da ativa chegou ao limiar. */
  ExitThreshold: "exit-threshold",
  /** A ativa está bloqueada por limite de uso. */
  ExitBlocked: "exit-blocked",
  /** A ativa não é da classe preferida e a preferida já tem folga de sobra. */
  ReturnPreferred: "return-preferred",
  NoCandidate: "no-candidate",
  /** Acima do limiar, e nenhuma outra que ainda responde está mais leve: segue nela até o limite. */
  NoLighterAccount: "no-lighter",
  /** Acima do limiar, mas a janela que prende a ativa reseta logo: segue nela até perto do limite. */
  StayNearReset: "stay-near-reset",
  /** No ritmo das últimas medições a ativa estoura antes da próxima rodada: sai antes. */
  ExitProjected: "exit-projected",
  /** Outra conta tem sobra na semana que reseta logo: vai gastar a sobra dela antes. */
  HarvestExpiring: "harvest-expiring",
  /** A colheita acabou (a semana da conta colhida resetou): volta para a conta de onde veio. */
  HarvestReturn: "harvest-return",
} as const;
export type UnattendedReason = (typeof UnattendedReason)[keyof typeof UnattendedReason];

export const WorstWindow = { Blocked: "blocked", FiveHour: "five-hour", Week: "week" } as const;
export type WorstWindow = (typeof WorstWindow)[keyof typeof WorstWindow];

export interface WorstUsage {
  readonly percent: number;
  readonly window: WorstWindow;
}

/** Pior janela de uma conta: o maior entre 5 h e semana; bloqueada vale 100. null = não medida. */
export function worstUsage(sample: UsageSample | undefined, now: Date): WorstUsage | null {
  if (sample === undefined) return null;
  if (blockState(sample, now).blocked) return { percent: FULL_PERCENT, window: WorstWindow.Blocked };
  const five = effectivePercent(sample.fiveHourPercent, sample.fiveHourResetsAt, now);
  const week = effectivePercent(sample.weeklyPercent, sample.weeklyResetsAt, now);
  if (five === null && week === null) return null;
  return (week ?? -1) >= (five ?? -1)
    ? { percent: week ?? 0, window: WorstWindow.Week }
    : { percent: five ?? 0, window: WorstWindow.FiveHour };
}

/** Colheita em andamento (guardada em auto-state.json pelo job). */
export interface HarvestState {
  /** Conta cuja sobra da semana está sendo gasta. */
  readonly harvestedAccountId: AccountId;
  /** Conta de onde a colheita saiu; para onde volta quando a semana colhida resetar. */
  readonly returnToAccountId: AccountId;
  /** Reset da semana colhida (ISO). */
  readonly weekResetsAt: string;
}

/** Quando a ativa deve sair, e por quê (para explicar a decisão). */
export interface ExitPlan {
  /** Janela que prende a ativa (a que precisa resetar para ela voltar abaixo do limiar). */
  readonly limitingWindow: WorstWindow;
  readonly resetAt: Date | null;
  /** O reset da janela que prende está perto: segue até `exitAtPercent`. */
  readonly nearReset: boolean;
  /** Percentual em que sai: o limiar (reset longe) ou o teto com reset perto. */
  readonly exitAtPercent: number;
  /** Projeção do percentual no horizonte, pelo ritmo das últimas medições; null = sem histórico. */
  readonly projectedPercent: number | null;
}

export const DestinationTier = {
  /** Sobra da semana que reseta logo (colheita). */
  Harvest: "harvest",
  BelowThreshold: "below-threshold",
  AboveThreshold: "above-threshold",
} as const;
export type DestinationTier = (typeof DestinationTier)[keyof typeof DestinationTier];

/** Candidata a destino, na ordem de preferência, com o porquê. */
export interface DestinationView {
  readonly accountId: AccountId;
  readonly class: AccountClass;
  readonly worst: WorstUsage;
  /** 100 menos a pior janela. */
  readonly slackPercent: number;
  /** Quando a folga expira (reset da janela que a limita); null = desconhecido. */
  readonly slackExpiresAt: Date | null;
  readonly tier: DestinationTier;
}

export interface UnattendedInput {
  readonly config: AutoConfig;
  readonly views: readonly AccountView[];
  readonly activeAccountId: AccountId | null;
  readonly usage: ReadonlyMap<AccountId, UsageSample>;
  readonly policy: Policy;
  readonly reservations: readonly Reservation[];
  readonly now: Date;
  readonly userHome: string;
  /** Pastas das sessões `claude` abertas. Vazio = só vale a regra padrão da política. */
  readonly folders: readonly string[];
  /** Não deu para descobrir as sessões: só contas da classe preferida são candidatas. */
  readonly foldersUnknown: boolean;
  /** Última troca (automática ou não); segura trocas seguidas. */
  readonly lastSwapAt: Date | null;
  readonly timeZone?: string;
  /** Medições anteriores por conta (mais antiga primeiro), para o ritmo de consumo. Ausente = sem projeção. */
  readonly history?: ReadonlyMap<AccountId, readonly UsageSample[]>;
  /** Colheita em andamento; ausente ou null = nenhuma. */
  readonly harvest?: HarvestState | null;
}

export interface Candidate {
  readonly accountId: AccountId;
  readonly worst: WorstUsage;
  readonly class: AccountClass;
}

export interface UnattendedDecision {
  readonly action: UnattendedAction;
  readonly reason: UnattendedReason;
  readonly from: AccountId | null;
  readonly to: AccountId | null;
  readonly fromWorst: WorstUsage | null;
  readonly toWorst: WorstUsage | null;
  /** Frase em português para o log. */
  readonly message: string;
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
  /** Em `wait`: quando a primeira conta volta abaixo do limiar; null = desconhecido. */
  readonly comebackAt: Date | null;
  readonly comebackAccountId: AccountId | null;
  /** Em `wait`: identifica a situação (contas envolvidas + horário de volta) para avisar uma vez só. */
  readonly situationKey: string | null;
  /** Rótulos das contas em situação de espera (para o aviso). */
  readonly waitingAccountIds: readonly AccountId[];
  /** Plano de saída da ativa; null quando não há ativa medida. */
  readonly plan: ExitPlan | null;
  /** Candidatas a destino na ordem de preferência (vazio quando não avaliou). */
  readonly ranking: readonly DestinationView[];
}

/**
 * Decisão da troca automática sem o dono presente (ADR docs/TROCA-INTELIGENTE.md). Pura (sem disco, sem relógio
 * próprio). Sai da ativa quando ela está bloqueada, a pior janela chega ao percentual de saída do plano (limiar com
 * reset longe, teto com reset perto) ou a projeção estoura a conta. Para onde ir: ordem por nível (colheita,
 * abaixo, acima do limiar) e pela folga que expira antes. Sem precisar sair, colhe a sobra da semana de outra conta
 * que reseta logo, volta da colheita e volta para a classe preferida. Só espera quando a ativa está bloqueada e
 * nenhuma outra serve. Respeita o intervalo mínimo e a reserva da ativa (bloqueada ignora os dois).
 */
export function decideUnattended(input: UnattendedInput): UnattendedDecision {
  const { config, now } = input;
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const activeView = input.views.find((view) => view.account.id === input.activeAccountId);
  const blank = {
    from: input.activeAccountId,
    to: null,
    fromWorst: null,
    toWorst: null,
    excluded: [],
    comebackAt: null,
    comebackAccountId: null,
    situationKey: null,
    waitingAccountIds: [],
    plan: null,
    ranking: [],
  };
  if (input.activeAccountId === null || activeView === undefined) {
    return {
      ...blank,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.NoActiveAccount,
      message: "O cofre não tem conta ativa no slot; não troco.",
    };
  }
  const activeId = input.activeAccountId;
  const activeSample = input.usage.get(activeId);
  const activeWorst = worstUsage(activeSample, now);
  if (activeWorst === null || activeSample === undefined) {
    return {
      ...blank,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.ActiveNotMeasured,
      message: `O uso da conta ativa (${activeId}) não foi medido; não troco às cegas.`,
    };
  }
  const blocked = activeWorst.window === WorstWindow.Blocked;
  const threshold = config.thresholdPercent;
  const plan = planExit(activeSample, activeWorst, config, now, input.history?.get(activeId) ?? []);
  const assessment = assessCandidates(input, activeView);
  const base = {
    ...blank,
    fromWorst: activeWorst,
    plan,
    ranking: assessment.ranking,
    excluded: assessment.excluded,
  };
  const percent = Math.round(activeWorst.percent);
  const heldBy = heldByOther(input.reservations, activeView, input.views, now);
  const intervalHolds =
    !blocked &&
    input.lastSwapAt !== null &&
    now.getTime() - input.lastSwapAt.getTime() < config.minMinutesBetweenSwaps * MS_PER_MINUTE;
  const intervalMessage = `Faz menos de ${config.minMinutesBetweenSwaps} min desde a última troca; espero.`;

  const reason = exitReason(plan, activeWorst, blocked);
  if (reason !== null) {
    const why = explainExit(reason, { activeId, percent, plan, params: config, now, zone });
    if (heldBy !== undefined && !blocked) {
      return {
        ...base,
        action: UnattendedAction.Keep,
        reason: UnattendedReason.ActiveReserved,
        message: `${why}, mas está reservada por ${heldBy.holder}; mantenho.`,
      };
    }
    if (intervalHolds) {
      return {
        ...base,
        action: UnattendedAction.Keep,
        reason: UnattendedReason.MinInterval,
        message: `${why}. ${intervalMessage}`,
      };
    }
    const best = pickDestination(assessment.ranking, activeWorst);
    if (best === undefined) {
      if (!blocked) {
        return {
          ...base,
          action: UnattendedAction.Keep,
          reason: UnattendedReason.NoLighterAccount,
          message: `${why}, mas nenhuma outra que ainda responde está mais leve; sigo nela até o limite.`,
        };
      }
      const comeback = comebackOf(input, activeView, activeWorst, threshold, assessment.limited);
      const when =
        comeback.at === null
          ? "sem horário de volta conhecido"
          : `a primeira volta às ${formatInstantPt(comeback.at, zone)}`;
      return {
        ...base,
        action: UnattendedAction.Wait,
        reason: UnattendedReason.NoCandidate,
        comebackAt: comeback.at,
        comebackAccountId: comeback.accountId,
        waitingAccountIds: comeback.waiting,
        situationKey: `${[...comeback.waiting].sort().join(",")}|${comeback.at?.toISOString() ?? "?"}`,
        message: `${why}, mas nenhuma outra conta tem folga permitida para as pastas abertas; ${when}.`,
      };
    }
    return {
      ...base,
      action: UnattendedAction.Swap,
      reason,
      to: best.accountId,
      toWorst: best.worst,
      message: `${why}. ${describeDestination(best, now, zone)}.`,
    };
  }

  if (activeWorst.percent >= threshold) {
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.StayNearReset,
      message: `A conta ativa (${activeId}) está em ${percent}% (limiar ${threshold}%); ${describeStay(plan, now, zone)}.`,
    };
  }

  const comeback = harvestReturnDecision(input, base, activeId, intervalHolds, heldBy !== undefined);
  if (comeback !== null) return comeback;

  const harvest = harvestDecision(input, base, activeSample, activeId, intervalHolds, heldBy !== undefined);
  if (harvest !== null) return harvest;

  if (activeView.account.class !== config.preferClass) {
    const ceiling = threshold - config.returnMarginPercent;
    const activeExpiry = slackExpiresAt(activeSample, activeWorst, now);
    const back = assessment.ranking.find(
      (candidate) =>
        candidate.class === config.preferClass &&
        candidate.worst.percent <= ceiling &&
        expiresNotAfter(candidate.slackExpiresAt, activeExpiry),
    );
    if (back !== undefined) {
      if (intervalHolds) {
        return {
          ...base,
          action: UnattendedAction.Keep,
          reason: UnattendedReason.MinInterval,
          message: `Dá para voltar para ${back.accountId}. ${intervalMessage}`,
        };
      }
      return {
        ...base,
        action: UnattendedAction.Swap,
        reason: UnattendedReason.ReturnPreferred,
        to: back.accountId,
        toWorst: back.worst,
        message: `A conta ${back.accountId} (classe preferida) está em ${Math.round(back.worst.percent)}%, com folga que não expira depois da da ativa; volto para ela.`,
      };
    }
  }
  return {
    ...base,
    action: UnattendedAction.Keep,
    reason: UnattendedReason.ActiveWithinLimit,
    message: `A conta ativa (${activeId}) está em ${percent}%, abaixo do limiar de ${threshold}%; ${describeStay(plan, now, zone)}; mantenho.`,
  };
}

type ExitReason =
  | typeof UnattendedReason.ExitBlocked
  | typeof UnattendedReason.ExitThreshold
  | typeof UnattendedReason.ExitProjected;

/** Por que a ativa precisa sair; null = segue. */
function exitReason(plan: ExitPlan, worst: WorstUsage, blocked: boolean): ExitReason | null {
  if (blocked) return UnattendedReason.ExitBlocked;
  if (worst.percent >= plan.exitAtPercent) return UnattendedReason.ExitThreshold;
  if (projectsOverflow(plan)) return UnattendedReason.ExitProjected;
  return null;
}

interface ExitContext {
  readonly activeId: AccountId;
  readonly percent: number;
  readonly plan: ExitPlan;
  readonly params: SmartSwapParams;
  readonly now: Date;
  readonly zone: string;
}

/** Primeira metade da frase de uma saída: o que aconteceu com a ativa e a regra do reset ou da projeção. */
function explainExit(reason: ExitReason, context: ExitContext): string {
  const { activeId, percent, plan, params, now, zone } = context;
  if (reason === UnattendedReason.ExitBlocked) return `A conta ativa (${activeId}) está bloqueada`;
  if (reason === UnattendedReason.ExitProjected) {
    return `A conta ativa (${activeId}) está em ${percent}%; ${describeProjection(plan, params, now)}`;
  }
  return `A conta ativa (${activeId}) chegou a ${percent}%; ${describeLeave(plan, now, zone)}`;
}

type Base = Omit<UnattendedDecision, "action" | "reason" | "message">;

/** A colheita acabou (a semana colhida resetou): volta para a conta de origem, se ela serve agora. */
function harvestReturnDecision(
  input: UnattendedInput,
  base: Base,
  activeId: AccountId,
  intervalHolds: boolean,
  reserved: boolean,
): UnattendedDecision | null {
  const harvest = input.harvest ?? null;
  if (harvest === null || harvest.harvestedAccountId !== activeId || reserved) return null;
  if (input.now.getTime() < Date.parse(harvest.weekResetsAt)) return null;
  const origin = base.ranking.find(
    (candidate) =>
      candidate.accountId === harvest.returnToAccountId && candidate.tier !== DestinationTier.AboveThreshold,
  );
  // Origem sem servir agora: segue a regra normal (a colheita fica registrada e a volta pode vir depois).
  if (origin === undefined) return null;
  if (intervalHolds) {
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.MinInterval,
      message: `A semana colhida de ${activeId} resetou e dá para voltar para ${origin.accountId}. Faz menos de ${input.config.minMinutesBetweenSwaps} min desde a última troca; espero.`,
    };
  }
  return {
    ...base,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.HarvestReturn,
    to: origin.accountId,
    toWorst: origin.worst,
    message: `A semana colhida de ${activeId} resetou: volto para ${origin.accountId} (${Math.round(origin.worst.percent)}% usado).`,
  };
}

/**
 * Colheita: outra conta tem sobra na semana que reseta logo. Não colhe se a própria ativa já está colhendo a
 * sobra da semana dela, nem tira a ativa reservada por outro.
 */
function harvestDecision(
  input: UnattendedInput,
  base: Base,
  activeSample: UsageSample,
  activeId: AccountId,
  intervalHolds: boolean,
  reserved: boolean,
): UnattendedDecision | null {
  const { config, now } = input;
  if (reserved || weekHarvestable(activeSample, config, now)) return null;
  const target = base.ranking.find((candidate) => candidate.tier === DestinationTier.Harvest);
  if (target === undefined) return null;
  const targetSample = input.usage.get(target.accountId);
  const weekSlack =
    (targetSample === undefined ? null : weekSlackPercent(targetSample, now)) ?? target.slackPercent;
  const zone = input.timeZone ?? DEFAULT_TIME_ZONE;
  const phrase = describeHarvest(target, weekSlack, activeId, now, zone);
  if (intervalHolds) {
    return {
      ...base,
      action: UnattendedAction.Keep,
      reason: UnattendedReason.MinInterval,
      message: `Dá para colher: ${phrase}. Faz menos de ${config.minMinutesBetweenSwaps} min desde a última troca; espero.`,
    };
  }
  return {
    ...base,
    action: UnattendedAction.Swap,
    reason: UnattendedReason.HarvestExpiring,
    to: target.accountId,
    toWorst: target.worst,
    message: `Colheita: ${phrase}.`,
  };
}

interface Assessment {
  /** Candidatas válidas, na ordem de preferência (nível, expiração, folga, classe, id). */
  readonly ranking: readonly DestinationView[];
  readonly excluded: readonly { accountId: AccountId; reason: string }[];
  /** Contas fora só por uso (não medidas não entram): servem para dizer quando alguma volta. */
  readonly limited: readonly { accountId: AccountId; worst: WorstUsage; sample: UsageSample }[];
}

function assessCandidates(input: UnattendedInput, activeView: AccountView): Assessment {
  const { config, now } = input;
  const threshold = config.thresholdPercent;
  const activeHash = activeView.account.accountHash;
  const excluded: { accountId: AccountId; reason: string }[] = [];
  const limited: { accountId: AccountId; worst: WorstUsage; sample: UsageSample }[] = [];
  const ranking: DestinationView[] = [];
  for (const view of input.views) {
    const account = view.account;
    if (account.id === activeView.account.id) continue;
    if (view.vault === null) {
      excluded.push({ accountId: account.id, reason: "não está no cofre" });
      continue;
    }
    if (activeHash !== null && account.accountHash === activeHash) {
      excluded.push({ accountId: account.id, reason: "é a mesma conta real da ativa" });
      continue;
    }
    if (input.foldersUnknown && account.class !== config.preferClass) {
      excluded.push({
        accountId: account.id,
        reason: "não deu para ver as pastas das sessões abertas; só a classe preferida é candidata",
      });
      continue;
    }
    const denied = firstDenied(input, account);
    if (denied !== null) {
      excluded.push({ accountId: account.id, reason: denied });
      continue;
    }
    if (heldByOther(input.reservations, view, input.views, now) !== undefined) {
      excluded.push({ accountId: account.id, reason: "reservada por outro titular" });
      continue;
    }
    const sample = input.usage.get(account.id);
    const worst = worstUsage(sample, now);
    if (sample === undefined || worst === null) {
      excluded.push({ accountId: account.id, reason: "uso não medido" });
      continue;
    }
    if (worst.window === WorstWindow.Blocked) {
      excluded.push({ accountId: account.id, reason: "bloqueada por limite de uso" });
      limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    // A cópia velha só tira a conta de candidata a entrar agora. Acima do limiar, o horário de volta
    // dela continua valendo para dizer quando alguma conta volta.
    if (view.vault.copyObsolete && view.vault.state === VaultState.Parked) {
      excluded.push({
        accountId: account.id,
        reason:
          "a cópia no cofre pode estar velha (o token pode ter sido renovado por fora); entre nela uma vez para renovar a cópia",
      });
      if (worst.percent >= threshold) limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    const slack = FULL_PERCENT - worst.percent;
    if (slack < config.minCandidateSlackPercent) {
      excluded.push({
        accountId: account.id,
        reason: `folga de ${Math.round(slack)}%, abaixo do mínimo de ${config.minCandidateSlackPercent}% para receber o slot`,
      });
      if (worst.percent >= threshold) limited.push({ accountId: account.id, worst, sample });
      continue;
    }
    ranking.push(destinationOf(account.id, account.class, sample, worst, config, now));
  }
  ranking.sort(compareDestinations(config.preferClass));
  return { ranking, excluded, limited };
}

/** Motivo da primeira pasta aberta que a política nega para a conta; null = permitida em todas. */
function firstDenied(input: UnattendedInput, account: AccountView["account"]): string | null {
  if (input.folders.length === 0) {
    return isPermitted(input.policy.defaultAllowed, account)
      ? null
      : "a regra padrão da política não aceita esta conta";
  }
  for (const folder of input.folders) {
    const verdict = checkFolderPolicy(input.policy, folder, account, input.userHome);
    if (!verdict.allowed) return `política: ${verdict.reason}`;
  }
  return null;
}

function heldByOther(
  reservations: readonly Reservation[],
  target: AccountView,
  views: readonly AccountView[],
  now: Date,
): Reservation | undefined {
  return reservations.find(
    (reservation) =>
      Date.parse(reservation.expiresAt) > now.getTime() &&
      views.some(
        (view) =>
          view.account.id === reservation.accountId &&
          (view.account.id === target.account.id ||
            (target.account.accountHash !== null && view.account.accountHash === target.account.accountHash)),
      ),
  );
}

interface Comeback {
  readonly at: Date | null;
  readonly accountId: AccountId | null;
  readonly waiting: readonly AccountId[];
}

/** Quando a primeira conta limitada por uso volta abaixo do limiar (reset da janela que a prende). */
function comebackOf(
  input: UnattendedInput,
  activeView: AccountView,
  activeWorst: WorstUsage,
  threshold: number,
  limited: Assessment["limited"],
): Comeback {
  const activeSample = input.usage.get(activeView.account.id);
  const entries = [
    ...(activeSample === undefined
      ? []
      : [{ accountId: activeView.account.id, worst: activeWorst, sample: activeSample }]),
    ...limited,
  ];
  let best: { at: Date; accountId: AccountId } | null = null;
  for (const entry of entries) {
    const at = returnTime(entry.sample, input.now, threshold);
    if (at !== null && (best === null || at.getTime() < best.at.getTime())) {
      best = { at, accountId: entry.accountId };
    }
  }
  return {
    at: best?.at ?? null,
    accountId: best?.accountId ?? null,
    waiting: entries.map((entry) => entry.accountId),
  };
}

/** Instante em que as janelas que prendem a conta (>= limiar ou bloqueio) já terão reiniciado. */
function returnTime(sample: UsageSample, now: Date, threshold: number): Date | null {
  const block = blockState(sample, now);
  const holding = [
    { percent: sample.fiveHourPercent, resetsAt: sample.fiveHourResetsAt },
    { percent: sample.weeklyPercent, resetsAt: sample.weeklyResetsAt },
  ].filter(
    (window) =>
      effectivePercent(window.percent, window.resetsAt, now) !== null &&
      (effectivePercent(window.percent, window.resetsAt, now) ?? 0) >= threshold,
  );
  const resets = holding.flatMap((window) =>
    window.resetsAt !== null && Date.parse(window.resetsAt) > now.getTime()
      ? [Date.parse(window.resetsAt)]
      : [],
  );
  if (resets.length > 0) return new Date(Math.max(...resets));
  return block.blocked ? block.until : null;
}
