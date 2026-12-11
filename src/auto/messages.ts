import type { AccountId } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { formatInstant } from "../meter/time.js";
import { describeRunway } from "./capacity.js";
import { type UnattendedDecision, type WorstUsage, WorstWindow } from "./unattended-decision.js";

/** Account label for the user. An email never goes out: a label containing "@" falls back to the id. */
export function labelOf(views: readonly AccountView[], accountId: AccountId): string {
  const label = views.find((view) => view.account.id === accountId)?.account.label ?? accountId;
  return label.includes("@") ? accountId : label;
}

function leftDescription(worst: WorstUsage | null): string {
  if (worst === null) return "usage unknown";
  const percent = Math.round(worst.percent);
  if (worst.window === WorstWindow.Blocked) return "blocked by a usage limit";
  return worst.window === WorstWindow.Week
    ? `${percent}% of the week used`
    : `${percent}% of the 5 h window used`;
}

function enteredDescription(worst: WorstUsage | null): string {
  return worst === null ? "usage unknown" : `${Math.round(worst.percent)}% used`;
}

export function swapDoneText(views: readonly AccountView[], decision: UnattendedDecision): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  const short =
    decision.followUpSoon === true && decision.toRunway?.minutes != null
      ? ` Heads up: ${describeRunway(decision.toRunway, "will")}; I will check again soon.`
      : "";
  return `Swapped the Claude Code account: left ${from}, ${leftDescription(decision.fromWorst)}; entered ${to}, ${enteredDescription(decision.toWorst)}.${short} Open conversations carry on; the next message already goes out through the new account. To go back: cca swap --undo.`;
}

export function swapFailedText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  restored: boolean,
): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return restored
    ? `Tried to swap the Claude Code account from ${from} to ${to}, but the swap failed and the previous state was restored; still ${from}. I only try again if the situation changes. Details: cca swap-log.`
    : `ATTENTION: tried to swap the Claude Code account from ${from} to ${to}, the swap failed and I could not restore it on my own. Check cca swap-log and run cca swap --undo --live while you are present.`;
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
      ? "I do not know when any of them comes back."
      : `The first to come back is ${labelOf(views, decision.comebackAccountId ?? "?")}, at ${formatInstant(decision.comebackAt, timeZone)}.`;
  return `No Claude Code account has headroom: ${labels} are above ${thresholdPercent}% or blocked. ${when} Staying on ${active} until then.`;
}

export function swapRefusedText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  rounds: number,
): string {
  const from = labelOf(views, decision.from ?? "?");
  const to = labelOf(views, decision.to ?? "?");
  return `The Claude Code account swap from ${from} to ${to} was refused for safety in ${rounds} consecutive runs, because the slot was being written by open Claude Code sessions. Nothing was swapped; still ${from}. I keep trying on every run. Details: cca swap-log.`;
}

export function unmeasuredAlarmText(views: readonly AccountView[], activeId: string, rounds: number): string {
  const active = labelOf(views, activeId);
  return `ALARM cca: the usage of the active Claude Code account (${active}) could not be measured in ${rounds} runs in a row, and no other account was measured with real headroom to move to. Nothing was swapped. Check with the cca MCP tool cca_status (live) and, if needed, cca_swap to a measured account with headroom.`;
}

export function overThresholdAlarmText(
  views: readonly AccountView[],
  activeId: string,
  percent: number,
  thresholdPercent: number,
): string {
  const active = labelOf(views, activeId);
  return `ALARM cca: the active Claude Code account (${active}) is at ${Math.round(percent)}%, above the ${thresholdPercent}% threshold, and the automatic swap did not move it. Check with the cca MCP tool cca_status and, if there is an account with headroom, use cca_swap.`;
}
