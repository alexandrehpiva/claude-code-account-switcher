import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { GuardService } from "../guard/guard-service.js";
import { pausedBySentinelText } from "../guard/messages.js";
import { AccountSource } from "../integration/account-source.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationStore } from "../registry/reservations.js";
import { SwapOutcome } from "../swap/constants.js";
import { SwapRefusalCode } from "../swap/errors.js";
import type { HotSwapper, SwapReport } from "../swap/swapper.js";
import type { AutoConfig } from "./auto-config.js";
import { type AutoState, AutoStateStore, nextHarvestState } from "./auto-state.js";
import type { CommandRunner } from "./command-runner.js";
import { noCandidateText, swapDoneText, swapFailedText, swapRefusedText } from "./messages.js";
import { CommandNotifier, type Notifier } from "./notifier.js";
import { discoverOpenFolders } from "./open-folders.js";
import {
  decideUnattended,
  UnattendedAction,
  type UnattendedDecision,
  UnattendedReason,
} from "./unattended-decision.js";
import { UsageHistoryStore } from "./usage-history.js";

const NOTIFY_SENT = "sent";
const NOTIFY_FAILED = "failed";
const NOTIFY_SKIPPED = "skipped";

/** Tentativas da mesma troca na mesma rodada quando o slot acabou de ser escrito (no total, a primeira inclusa). */
export const SWAP_MAX_ATTEMPTS = 4;
/** Espera entre as tentativas: mais que a janela de escrita recente do slot (10 s), então a próxima já a vê vazia. */
export const SWAP_RETRY_DELAY_MS = 15_000;
/** Rodadas seguidas totalmente recusadas por escrita recente até avisar o dono (uma vez). */
export const REFUSAL_NOTIFY_ROUNDS = 2;
const MS_PER_SECOND = 1000;

export type Sleep = (ms: number) => Promise<void>;

/** Espera de verdade (`setTimeout`); testes injetam um `sleep` que só avança o relógio. */
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export interface UnattendedContext {
  /** true = mede de novo ignorando o cache (disparo pelo hook de limite do Claude Code). */
  readonly fresh?: boolean;
  readonly paths: CcaPaths;
  readonly config: AutoConfig;
  readonly swapper: HotSwapper;
  readonly clock: ClockPort;
  readonly meterRunner: ProcessRunner;
  readonly claudeCommand: string;
  readonly timeZone: string;
  readonly commands: CommandRunner;
  /** Só testes: troca o envio do aviso. Padrão: `notify.command` do auto.json. */
  readonly notifier?: Notifier;
  /** Só testes: troca a espera entre as tentativas da troca recusada por escrita recente. Padrão: `setTimeout`. */
  readonly sleep?: Sleep;
  /** false = só decide e grava a decisão (sem trocar nem avisar). */
  readonly apply: boolean;
  readonly log: (line: string) => void;
}

export interface UnattendedResult {
  readonly decision: UnattendedDecision;
  /** Resultado da troca (`committed`, `refused`...) ou null se não houve tentativa. */
  readonly outcome: string | null;
  readonly journalId: string | null;
  /** O aviso saiu? null = não houve aviso a dar. */
  readonly notified: boolean | null;
}

/**
 * Um ciclo da troca automática: sincroniza com o slot, mede, decide e (com `apply`) troca e avisa.
 * Falha do aviso nunca desfaz a troca; vira evento. Com `apply` também grava as medições novas no histórico
 * curto (`usage-history.json`) e a colheita em andamento (`auto-state.json`); sem `apply` não grava nada além
 * do evento de decisão. Troca recusada por escrita recente no slot é repetida na mesma rodada (até
 * `SWAP_MAX_ATTEMPTS`, com `SWAP_RETRY_DELAY_MS` entre elas); sem sucesso, `lastSwapAt` não é gravado e a
 * próxima rodada repete a decisão. Duas rodadas seguidas totalmente recusadas (`auto-state.json`, campo
 * `refusal`) avisam o dono uma vez; troca concluída ou decisão que não é troca zera o registro.
 */
export async function runUnattendedCycle(context: UnattendedContext): Promise<UnattendedResult> {
  const { paths, config, clock, log } = context;
  const events = new EventLog(paths.eventsFile);
  const stateStore = new AutoStateStore(paths.autoStateFile);

  const external = await context.swapper.syncWithSlot();
  if (external !== null) log(`Aviso: ${external}.`);

  const snapshot = await new AccountSource(paths).load();
  const activeId = snapshot.state.activeAccountId;
  const blocked = new Set(snapshot.views.filter((view) => !view.runnableNow).map((view) => view.account.id));
  const meter = createDefaultMeter({
    paths,
    clock,
    runner: context.meterRunner,
    claudeCommand: context.claudeCommand,
    timeZone: context.timeZone,
    commandApplies: (account) => !blocked.has(account.id),
  });
  const measurable = snapshot.views.filter(isAnthropicMeasurable).map((view) => view.account);
  const readings = await meter.measure(measurable, { live: true, fresh: context.fresh === true });
  const open = await discoverOpenFolders(context.commands);
  const { policy } = await new PolicyStore(paths.policyFile).load();
  let state = await stateStore.load();
  // Grava só o que mudou; o estado em memória acompanha, para os `save` seguintes da rodada partirem dele.
  const save = async (patch: Partial<AutoState>): Promise<void> => {
    const next = { ...state, ...patch };
    if (JSON.stringify(next) === JSON.stringify(state)) return;
    state = next;
    await stateStore.save(state);
  };
  const history = new UsageHistoryStore(paths.usageHistoryFile);
  const now = clock.now();

  const decision = decideUnattended({
    config,
    views: snapshot.views,
    activeAccountId: snapshot.state.activeAccountId,
    usage: new Map(readings.map((reading) => [reading.accountId, reading.sample])),
    policy,
    reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
    now,
    userHome: paths.userHome,
    folders: open.folders,
    foldersUnknown: open.unknown,
    lastSwapAt: lastSwapOf(state.lastSwapAt, snapshot.state.lastSwap?.finishedAt ?? null),
    timeZone: context.timeZone,
    history: await history.load(),
    harvest: state.harvest,
  });
  if (context.apply) {
    try {
      await history.record(
        readings.map((reading) => reading.sample),
        now,
      );
    } catch {
      // O histórico só alimenta a projeção; falhar em gravá-lo não pode travar a troca.
      log("Aviso: não consegui gravar o histórico de medições.");
    }
  }
  const swapping = decision.action === UnattendedAction.Swap && decision.to !== null;
  await events.append(
    eventOf(config, now, EventType.AutoDecision, decision, decision.action, swapping && context.apply),
  );
  log(`${decision.action}: ${decision.message}`);

  const notifier =
    context.notifier ??
    (config.notify === null ? null : new CommandNotifier(context.commands, config.notify.command));
  const notify = async (text: string): Promise<boolean> => {
    if (notifier === null) {
      await events.append(
        notifyEvent(config, clock.now(), decision, NOTIFY_SKIPPED, "sem destino de aviso configurado"),
      );
      return false;
    }
    try {
      await notifier.send(text);
      await events.append(notifyEvent(config, clock.now(), decision, NOTIFY_SENT, text));
      return true;
    } catch {
      // Texto fixo: a mensagem do erro pode carregar argumentos do comando.
      await events.append(
        notifyEvent(
          config,
          clock.now(),
          decision,
          NOTIFY_FAILED,
          "falha ao enviar o aviso; a troca foi mantida",
        ),
      );
      log("Falha ao enviar o aviso; a troca foi mantida.");
      return false;
    }
  };

  if (decision.action === UnattendedAction.Wait) {
    if (!context.apply) return { decision, outcome: null, journalId: null, notified: null };
    await save({ harvest: nextHarvestState(state.harvest, decision, null, activeId), refusal: null });
    if (state.noCandidateKey === decision.situationKey) {
      return { decision, outcome: null, journalId: null, notified: null };
    }
    await save({ noCandidateKey: decision.situationKey });
    const notified = await notify(
      noCandidateText(snapshot.views, decision, config.thresholdPercent, context.timeZone),
    );
    return { decision, outcome: null, journalId: null, notified };
  }

  if (!swapping || decision.to === null || !context.apply) {
    if (context.apply && !swapping) {
      await save({ harvest: nextHarvestState(state.harvest, decision, null, activeId), refusal: null });
      if (
        decision.action === UnattendedAction.Keep &&
        (decision.reason === UnattendedReason.ActiveWithinLimit ||
          decision.reason === UnattendedReason.NoLighterAccount)
      ) {
        // A situação passou: um novo aperto futuro volta a ser avisado.
        await save({ noCandidateKey: null, failureKey: null });
      }
    }
    return { decision, outcome: null, journalId: null, notified: null };
  }

  // Vigia: com a troca pausada (versão nova do Claude Code que não passou, ou slot incoerente) não troca nada.
  // A autorização do dono em auto.json fica intacta; só o vigia religa (cca guard resume).
  const guard = new GuardService({ paths, clock, notifier, log });
  const pause = await guard.currentPause();
  if (pause !== null) {
    const text = pausedBySentinelText(pause.version, pause.reason);
    await events.append({
      ...eventOf(config, now, EventType.AutoDecision, decision, "paused", false),
      reason: "guard-paused",
      message: text,
    });
    log(text);
    return { decision, outcome: null, journalId: null, notified: null };
  }

  const failureKey = `${decision.from ?? "?"}->${decision.to}`;
  const sleep = context.sleep ?? realSleep;
  let report: SwapReport;
  // Algum Claude Code abre sessão ou renova a credencial a cada ~25 s e a trava recusa a troca por 10 s; a recusa
  // por escrita recente passa sozinha, então repete na mesma rodada. Cada tentativa é um evento e uma linha de log.
  for (let attempt = 1; ; attempt += 1) {
    report = await context.swapper.swap(decision.to);
    await events.append({
      ...eventOf(config, clock.now(), EventType.AutoSwap, decision, report.outcome, true),
      journalId: report.journalId,
    });
    const retryable =
      report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.RecentSlotWrite;
    const label =
      attempt === 1 && !retryable ? "troca" : `troca (tentativa ${attempt} de ${SWAP_MAX_ATTEMPTS})`;
    log(`${label}: ${report.outcome}. ${report.messages.join(" ")}`);
    if (!retryable || attempt >= SWAP_MAX_ATTEMPTS) break;
    log(`Escrita recente no slot; tento de novo em ${SWAP_RETRY_DELAY_MS / MS_PER_SECOND} s.`);
    await sleep(SWAP_RETRY_DELAY_MS);
  }

  if (report.outcome === SwapOutcome.Committed) {
    await save({
      lastSwapAt: clock.now().toISOString(),
      noCandidateKey: null,
      failureKey: null,
      harvest: nextHarvestState(state.harvest, decision, report.outcome, decision.to),
      refusal: null,
    });
    const notified = await notify(swapDoneText(snapshot.views, decision));
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  await save({ harvest: nextHarvestState(state.harvest, decision, report.outcome, activeId) });
  if (report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.RecentSlotWrite) {
    // Todas as tentativas da rodada recusadas: conta a rodada; na segunda seguida avisa o dono, uma vez só.
    const previous = state.refusal;
    const sameSwap = previous !== null && previous.key === failureKey;
    const rounds = sameSwap ? previous.rounds + 1 : 1;
    const due = rounds >= REFUSAL_NOTIFY_ROUNDS && !(sameSwap && previous.notified);
    await save({ refusal: { key: failureKey, rounds, notified: due || (sameSwap && previous.notified) } });
    if (!due) return { decision, outcome: report.outcome, journalId: report.journalId, notified: null };
    const notified = await notify(swapRefusedText(snapshot.views, decision, rounds));
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  const failed: readonly string[] = [SwapOutcome.RolledBack, SwapOutcome.RestoreFailed];
  if (failed.includes(report.outcome) && state.failureKey !== failureKey) {
    await save({ failureKey });
    const notified = await notify(
      swapFailedText(snapshot.views, decision, report.outcome !== SwapOutcome.RestoreFailed),
    );
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  if (report.outcome === SwapOutcome.Refused && report.refusalCode === SwapRefusalCode.IncoherentSlot) {
    // Estado incoerente do slot: o que o Claude Code grava não bate com o esperado. O vigia pausa e avisa uma vez.
    const notified = await guard.pauseForIncoherentSlot(report.messages.join(" "));
    return { decision, outcome: report.outcome, journalId: report.journalId, notified };
  }
  // Recusada (ex.: escrita recente no slot) ou já avisada: tenta na próxima execução, sem aviso.
  return { decision, outcome: report.outcome, journalId: report.journalId, notified: null };
}

/** Última troca, automática (`auto-state.json`) ou não (`swap-state.json`): a mais recente das duas. */
export function lastSwapOf(autoLastSwapAt: string | null, vaultLastSwapAt: string | null): Date | null {
  const times = [autoLastSwapAt, vaultLastSwapAt].flatMap((value) =>
    value === null ? [] : [Date.parse(value)],
  );
  return times.length === 0 ? null : new Date(Math.max(...times));
}

function eventOf(
  config: AutoConfig,
  at: Date,
  type: CcaEvent["type"],
  decision: UnattendedDecision,
  action: string,
  applied: boolean,
): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type,
    action,
    reason: decision.reason,
    from: decision.from,
    to: decision.to,
    folder: "",
    thresholdPercent: config.thresholdPercent,
    fiveHourPercent: null,
    blocked: decision.fromWorst?.window === "blocked",
    applied,
    message: decision.message,
    worstPercent: decision.fromWorst?.percent ?? null,
    unattended: true,
  };
}

function notifyEvent(
  config: AutoConfig,
  at: Date,
  decision: UnattendedDecision,
  action: string,
  message: string,
): CcaEvent {
  return { ...eventOf(config, at, EventType.AutoNotify, decision, action, true), message };
}
