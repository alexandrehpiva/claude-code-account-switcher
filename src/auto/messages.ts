import type { AccountId } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { formatInstantPt } from "../meter/time.js";
import { type UnattendedDecision, type WorstUsage, WorstWindow } from "./unattended-decision.js";

/** Rótulo da conta para o dono. E-mail nunca vai: rótulo com arroba cai para o id. */
export function labelOf(views: readonly AccountView[], accountId: AccountId): string {
  const label = views.find((view) => view.account.id === accountId)?.account.label ?? accountId;
  return label.includes("@") ? accountId : label;
}

function leftDescription(worst: WorstUsage | null): string {
  if (worst === null) return "uso desconhecido";
  const percent = Math.round(worst.percent);
  if (worst.window === WorstWindow.Blocked) return "bloqueada por limite de uso";
  return worst.window === WorstWindow.Week
    ? `${percent}% da semana usada`
    : `${percent}% da janela de 5 h usada`;
}

function enteredDescription(worst: WorstUsage | null): string {
  return worst === null ? "uso desconhecido" : `${Math.round(worst.percent)}% usado`;
}

export function swapDoneText(views: readonly AccountView[], decision: UnattendedDecision): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return `Troquei a conta do Claude Code: saiu ${from}, ${leftDescription(decision.fromWorst)}; entrou ${to}, ${enteredDescription(decision.toWorst)}. As conversas abertas seguem; a próxima mensagem já sai pela conta nova. Para voltar: cca swap --undo.`;
}

export function swapFailedText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  restored: boolean,
): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return restored
    ? `Tentei trocar a conta do Claude Code de ${from} para ${to}, mas a troca falhou e o estado anterior foi restaurado; continua ${from}. Só tento de novo se a situação mudar. Detalhes: cca swap-log.`
    : `ATENÇÃO: tentei trocar a conta do Claude Code de ${from} para ${to}, a troca falhou e não consegui restaurar sozinho. Veja cca swap-log e rode cca swap --undo --live com você presente.`;
}

export function noCandidateText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  thresholdPercent: number,
  timeZone: string,
): string {
  const labels = decision.waitingAccountIds.map((id) => labelOf(views, id)).join(", ");
  const active = labelOf(views, decision.from ?? "?");
  const when =
    decision.comebackAt === null
      ? "Não sei quando alguma volta."
      : `A primeira a voltar é ${labelOf(views, decision.comebackAccountId ?? "?")}, às ${formatInstantPt(decision.comebackAt, timeZone)}.`;
  return `Nenhuma conta do Claude Code com folga: ${labels} estão acima de ${thresholdPercent}% ou bloqueadas. ${when} Sigo na ${active} até lá.`;
}

export function swapRefusedText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  rounds: number,
): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return `A troca da conta do Claude Code de ${from} para ${to} foi recusada por segurança em ${rounds} rodadas seguidas, porque o slot estava sendo escrito por sessões abertas do Claude Code. Nada foi trocado; continua ${from}. Sigo tentando a cada rodada. Detalhes: cca swap-log.`;
}
