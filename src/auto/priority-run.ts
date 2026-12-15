// The priority inside an unattended run: loads it, applies `decideWithPriority` to the default decision, writes
// the phase and the end (only with `apply`), the events and the notices. The run and the router both ask this
// module, so they see the same decision.
import type { OriginName } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import { GuardStateStore } from "../guard/guard-state.js";
import { type CcaEvent, type EventLog, EventType } from "../integration/events.js";
import { NotifyKind } from "../notify/settings.js";
import { labelOf } from "./messages.js";
import { decideWithPriority, type PriorityOutcome } from "./priority-decision.js";
import { priorityEndedText } from "./priority-messages.js";
import {
  identityOf,
  PriorityEndReason,
  type PriorityIdentity,
  PriorityPhase,
  type PriorityState,
  PriorityStore,
} from "./priority-store.js";
import {
  UnattendedAction,
  type UnattendedDecision,
  type UnattendedInput,
  UnattendedReason,
} from "./unattended-decision.js";

export interface PriorityNotice {
  readonly text: string;
  readonly kind: NotifyKind;
}

export interface PriorityRunDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly events: EventLog;
  /** false = only decides: nothing is written (no phase, no end, no event, no notice). */
  readonly apply: boolean;
  readonly origin: OriginName;
  readonly log: (line: string) => void;
}

export interface PriorityEvaluation {
  /** What the run applies. */
  readonly decision: UnattendedDecision;
  /** Notices to send once, after the notifier exists (the end of a priority by itself). */
  readonly notices: readonly PriorityNotice[];
  /** The priority in force after this evaluation; null = none. */
  readonly identity: PriorityIdentity | null;
  readonly outcome: PriorityOutcome | null;
}

/** Is swapping paused by the guard? Read the same way the swap step reads it. */
export async function isGuardPaused(paths: CcaPaths): Promise<boolean> {
  return (await new GuardStateStore(paths.guardStateFile).load()).paused !== null;
}

export function priorityStoreOf(paths: CcaPaths): PriorityStore {
  return new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
}

function eventOf(
  input: UnattendedInput,
  type: CcaEvent["type"],
  fields: Pick<CcaEvent, "action" | "reason" | "message" | "from" | "to"> & Partial<CcaEvent>,
  origin: OriginName,
): CcaEvent {
  return {
    version: 1,
    at: input.now.toISOString(),
    type,
    folder: "",
    thresholdPercent: input.config.thresholdPercent,
    fiveHourPercent: null,
    blocked: false,
    applied: true,
    unattended: true,
    origin,
    ...fields,
  };
}

function phaseKey(priority: PriorityState): string {
  return `${priority.phase}|${priority.waiting?.kind ?? ""}|${priority.relayingTo ?? ""}`;
}

/**
 * Applies the priority in force (if any) to the default decision. With `apply` it persists the new phase, ends the
 * priority when the evaluation says so (the end is recorded once even if two runs decide it together) and writes
 * `priority.phase` / `priority.ended`. Never throws: a failure to read or write the priority leaves the default
 * decision in place.
 */
export async function evaluatePriority(
  deps: PriorityRunDeps,
  input: UnattendedInput,
  base: UnattendedDecision,
): Promise<PriorityEvaluation> {
  const untouched: PriorityEvaluation = { decision: base, notices: [], identity: null, outcome: null };
  try {
    const store = priorityStoreOf(deps.paths);
    const { priority } = await store.load();
    if (priority === null) return untouched;
    const outcome = decideWithPriority({
      input,
      base,
      priority,
      guardPaused: await isGuardPaused(deps.paths),
    });
    if (!deps.apply) {
      return {
        decision: outcome.decision,
        notices: [],
        identity: outcome.end === null ? identityOf(priority) : null,
        outcome,
      };
    }
    const label = labelOf(input.views, priority.accountId);
    if (outcome.end !== null) {
      const ended = await store.end(outcome.end, input.now, identityOf(priority));
      const notices: PriorityNotice[] = [];
      if (ended !== null) {
        await deps.events.append(
          eventOf(
            input,
            EventType.PriorityEnded,
            {
              action: "ended",
              reason: outcome.end,
              from: priority.accountId,
              to: null,
              message: `The priority of ${label} ended (${outcome.end}).`,
            },
            deps.origin,
          ),
        );
        const text = priorityEndedText(outcome.end, label);
        if (text !== null) {
          notices.push({
            text,
            kind: outcome.end === PriorityEndReason.LoginInvalid ? NotifyKind.Refusal : NotifyKind.Swap,
          });
        }
      }
      return { decision: outcome.decision, notices, identity: null, outcome };
    }
    if (outcome.phase !== null) {
      const next = await store.setPhase(identityOf(priority), outcome.phase);
      if (next !== null && phaseKey(next) !== phaseKey(priority)) {
        await deps.events.append(phaseEvent(input, next, outcome, base, label, deps.origin));
      }
    }
    return { decision: outcome.decision, notices: [], identity: identityOf(priority), outcome };
  } catch {
    deps.log("Notice: the priority could not be evaluated; the normal rule decides.");
    return untouched;
  }
}

function phaseEvent(
  input: UnattendedInput,
  state: PriorityState,
  outcome: PriorityOutcome,
  base: UnattendedDecision,
  label: string,
  origin: OriginName,
): CcaEvent {
  const message =
    state.phase === PriorityPhase.Waiting
      ? `The priority of ${label} waits: ${state.waiting?.detail ?? "something prevents it"}.`
      : state.phase === PriorityPhase.Relaying
        ? `The 5 h window of ${label} is full: the normal rule uses ${state.relayingTo === null ? "another account" : labelOf(input.views, state.relayingTo)} and the priority comes back when it reopens.`
        : `The priority of ${label} holds the slot.`;
  return eventOf(
    input,
    EventType.PriorityPhase,
    {
      action: state.phase,
      reason:
        outcome.reason ?? (state.phase === PriorityPhase.Relaying ? base.reason : `priority-${state.phase}`),
      from: input.activeAccountId,
      to: state.accountId,
      message,
    },
    origin,
  );
}

/**
 * After a committed swap that was the priority's own (`priority-enter` or `priority-return`): the account is in the
 * slot, so the phase is `holding`. Never throws.
 */
export async function markPriorityEntered(
  deps: PriorityRunDeps,
  input: UnattendedInput,
  identity: PriorityIdentity | null,
  decision: UnattendedDecision,
): Promise<void> {
  const own: readonly string[] = [UnattendedReason.PriorityEnter, UnattendedReason.PriorityReturn];
  if (identity === null || decision.action !== UnattendedAction.Swap || !own.includes(decision.reason))
    return;
  try {
    const store = priorityStoreOf(deps.paths);
    const next = await store.setPhase(identity, {
      phase: PriorityPhase.Holding,
      phaseSince: deps.clock.now().toISOString(),
      waiting: null,
      relayingTo: null,
      returnAt: null,
    });
    if (next === null) return;
    await deps.events.append(
      eventOf(
        input,
        EventType.PriorityPhase,
        {
          action: PriorityPhase.Holding,
          reason: decision.reason,
          from: decision.from,
          to: identity.accountId,
          message: `The priority of ${labelOf(input.views, identity.accountId)} is back in the slot.`,
        },
        deps.origin,
      ),
    );
  } catch {
    deps.log("Notice: the priority phase could not be written.");
  }
}
