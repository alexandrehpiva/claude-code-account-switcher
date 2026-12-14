import { Platform, type PlatformName, restartHint, ScheduledJob } from "../core/platform.js";
import type { AccountId } from "../core/types.js";
import type { AccountView } from "../integration/slot-model.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { describeRunway } from "./capacity.js";
import {
  rejectionPhrase,
  UnattendedAction,
  type UnattendedDecision,
  UnattendedReason,
  type WorstUsage,
  WorstWindow,
} from "./unattended-decision.js";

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

export function swapDoneText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  timeZone: string = DEFAULT_TIME_ZONE,
): string {
  if (decision.reason === UnattendedReason.ExitAllSpent && decision.comebackAt !== null) {
    const to = labelOf(views, decision.to ?? "?");
    return `Every Claude Code account is spent. I moved the slot to ${to}, the first to return, at ${formatInstant(decision.comebackAt, timeZone)}; I keep measuring all of them and move on the moment any has headroom. To go back: cca swap --undo.`;
  }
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

/** The active account is over the threshold, other accounts are lighter, but not by the minimum gain: staying is the right call. */
export function noGainText(
  views: readonly AccountView[],
  decision: UnattendedDecision,
  minGainPercent: number,
): string {
  const active = labelOf(views, decision.from ?? "?");
  const names = decision.waitingAccountIds.map((id) => labelOf(views, id)).join(", ");
  const percent = decision.fromWorst === null ? "?" : String(Math.round(decision.fromWorst.percent));
  return `The active Claude Code account (${active}) is at ${percent}%, above the threshold, but ${names} ${decision.waitingAccountIds.length === 1 ? "is" : "are"} not at least ${minGainPercent} points lighter, so swapping would only trade one tight account for another. Staying on ${active} until one of them gains room or resets.`;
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

export interface UnmeasuredAlarmInput {
  readonly views: readonly AccountView[];
  readonly activeId: string;
  readonly rounds: number;
  /** Safe text of what each source said when it failed (see `MeterReading.failures`). */
  readonly failures: readonly string[];
  readonly decision: UnattendedDecision;
  readonly timeZone: string;
  /** Default: macOS. Says how to restart the jobs on this platform. */
  readonly platform?: PlatformName;
}

/** How the alarm tells an agent to restart the cca jobs. */
function restartJobsText(platform: PlatformName): string {
  const first = `\`${restartHint(platform, ScheduledJob.Auto)}\``;
  return platform === Platform.Linux
    ? `${first}, and the other cca-*.service units`
    : `${first}, and the other com.claude-accounts.* jobs`;
}

/** Why each account that is not the active one cannot take the slot, one clause per account. */
function ineligibleList(input: UnmeasuredAlarmInput): string {
  const { views, decision, timeZone, activeId } = input;
  const byCode = decision.rejected
    .filter((entry) => entry.accountId !== activeId)
    .map((entry) => `${labelOf(views, entry.accountId)} (${rejectionPhrase(entry.reason, timeZone)})`);
  const coded = new Set(decision.rejected.map((entry) => entry.accountId));
  const bySentence = decision.excluded
    .filter((entry) => !coded.has(entry.accountId) && entry.accountId !== activeId)
    .map((entry) => `${labelOf(views, entry.accountId)} (${entry.reason})`);
  const all = [...byCode, ...bySentence];
  return all.length === 0
    ? "There is no other account to look at."
    : `Accounts ruled out: ${all.join("; ")}.`;
}

/**
 * The alarm for a measurement that keeps failing. It says the exact error, what may have changed, what to do, and
 * what has already been done to buy time: the move to the account with the most real headroom, or, when none
 * qualifies, the list of accounts with the reason for each and the time the first one returns.
 */
export function unmeasuredAlarmText(input: UnmeasuredAlarmInput): string {
  const { views, activeId, rounds, failures, decision, timeZone } = input;
  const active = labelOf(views, activeId);
  const error =
    failures.length === 0 ? "no source returned a reading and none reported an error" : failures.join("; ");
  const head = `ALARM cca: the usage of the active Claude Code account (${active}) could not be measured in ${rounds} runs in a row. Error: ${error}.`;
  const cause = `What may have changed: the output format of \`claude -p /usage\` (the parser is src/meter/usage-parser.ts), the Claude Code version, or the Anthropic API behind it. Please check and fix this urgently: adjust the parser or the measurement, then restart the jobs (${restartJobsText(input.platform ?? Platform.Macos)}).`;
  if (decision.action === UnattendedAction.Swap && decision.to !== null) {
    const to = labelOf(views, decision.to);
    const at =
      decision.toWorst === null
        ? ""
        : `, measured at ${Math.round(decision.toWorst.percent)}% in its tightest window`;
    return `${head} ${cause} To buy time I am moving the slot now to ${to}${at}, the account with the most real headroom (5 h and week measured, valid login).`;
  }
  const back =
    decision.comebackAt === null
      ? "I do not know when any of them returns."
      : `The first to return is ${labelOf(views, decision.comebackAccountId ?? "?")}, at ${formatInstant(decision.comebackAt, timeZone)}.`;
  return `${head} ${cause} There is NO account eligible to receive the slot, so I am staying on ${active}. ${ineligibleList(input)} ${back}`;
}

/** The measurement of the active account works again after an alarm. */
export function measurementRecoveredText(views: readonly AccountView[], activeId: string): string {
  return `cca: the usage of the active Claude Code account (${labelOf(views, activeId)}) is being measured again. The earlier alarm is over; the monitor is back to its normal pace.`;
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

/**
 * The alarm that says an account has headroom again after every one was spent, with the sessions that stopped on the
 * limit. It only hands the list over: whether and how to wake each session is the assistant's call.
 */
export function recoveredAlarmText(
  views: readonly AccountView[],
  activeId: string,
  swappedTo: string | null,
  sessionsText: string,
  resumes = false,
): string {
  const active = labelOf(views, swappedTo ?? activeId);
  const how =
    swappedTo === null
      ? `${active} has headroom again and is the active account`
      : `the slot was moved to ${active}, which has headroom again`;
  return `cca: every Claude Code account was spent and now ${how}. ${resumes ? "Wake mode is resume, so cca resumes the sessions whose process is gone." : "Nothing was woken by cca."} ${sessionsText}`;
}
