import { AutoConfigStore, effectiveAutoConfig, isUnattendedAllowed } from "../auto/auto-config.js";
import type { CommandRunner } from "../auto/command-runner.js";
import { labelOf } from "../auto/messages.js";
import { discoverOpenFolders } from "../auto/open-folders.js";
import { enterObstacle } from "../auto/priority-decision.js";
import { hoursMinutes } from "../auto/priority-messages.js";
import { isGuardPaused } from "../auto/priority-run.js";
import { type PriorityStatus, priorityStatus } from "../auto/priority-status.js";
import {
  DEFAULT_STOP_AT_PERCENT,
  identityOf,
  MAX_PRIORITY_MINUTES,
  MIN_PRIORITY_MINUTES,
  PriorityEndReason,
  PriorityPhase,
  type PriorityState,
  PriorityStore,
  type PriorityWaiting,
} from "../auto/priority-store.js";
import type { SwapRuntime } from "../cli/swap-commands.js";
import { ErrorCode } from "../core/error-codes.js";
import { Origin, type OriginName } from "../core/origin.js";
import type { PlatformName } from "../core/platform.js";
import { AccountSource } from "../integration/account-source.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationStore } from "../registry/reservations.js";
import { swapPatiently } from "../swap/patient-swap.js";
import { recordAppAction } from "./audit.js";
import { ConfirmAction, type ConfirmationRecord } from "./confirmation.js";
import { AppError, errorOfSwapReport } from "./errors.js";
import type { AppSession } from "./session.js";

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const MAX_PRIORITY_MS = MAX_PRIORITY_MINUTES * MS_PER_MINUTE;
const DURATION = /^(\d{1,3}):([0-5]\d)$/;

export interface PriorityAppDeps {
  readonly runtime: SwapRuntime;
  readonly commands: CommandRunner;
  readonly platform?: PlatformName;
  readonly timeZone?: string;
}

/** `hh:mm` as minutes; null for anything else (`1:5`, `abc`, `-1:00`, `01:60`). */
export function parseDurationMinutes(text: string): number | null {
  const match = DURATION.exec(text.trim());
  if (match === null) return null;
  return Number(match[1]) * MINUTES_PER_HOUR + Number(match[2]);
}

function durationOf(text: string, flag: string): number {
  const minutes = parseDurationMinutes(text);
  if (minutes === null) {
    throw new AppError(ErrorCode.InvalidValue, `${flag} must be a duration as hh:mm, for example 05:00.`);
  }
  return minutes;
}

function stopAtOf(text: string | undefined): number {
  if (text === undefined) return DEFAULT_STOP_AT_PERCENT;
  const value = Number(text);
  if (text.trim() === "" || !Number.isFinite(value) || value < 1 || value > 100) {
    throw new AppError(ErrorCode.InvalidValue, "--stop-at must be a percent from 1 to 100.");
  }
  return value;
}

export interface PriorityStartInput {
  readonly id: string;
  readonly forText: string;
  readonly stopAtText: string | undefined;
  readonly live: boolean;
}

export interface PriorityStartPayload extends PriorityStatus {
  /** The account of the priority this one replaced; null = none ran. */
  readonly replaced: string | null;
  /** The swap that took the account into the slot; null = it was already there, or the priority waits. */
  readonly swap: {
    readonly outcome: string;
    readonly from: string | null;
    readonly to: string | null;
    readonly journalId: string | null;
  } | null;
  readonly [key: string]: unknown;
}

export interface PriorityEndPayload extends PriorityStatus {
  /** The priority this command ended; null = there was none. */
  readonly ended: { readonly accountId: string; readonly reason: string } | null;
  readonly [key: string]: unknown;
}

function eventOf(
  at: Date,
  type: CcaEvent["type"],
  fields: Pick<CcaEvent, "action" | "reason" | "message" | "from" | "to"> & Partial<CcaEvent>,
  origin: OriginName,
): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type,
    folder: "",
    thresholdPercent: 0,
    fiveHourPercent: null,
    blocked: false,
    applied: true,
    unattended: false,
    origin,
    ...fields,
  };
}

/**
 * `cca priority start <id> --for hh:mm [--stop-at n]`. Order: the arguments, the authorization (unattended swapping
 * must be on), the account (known, in the vault, identity intact), what would stop it from entering (guard, folder
 * policy, reservation), the confirmation, then the swap and only then the record: a swap that fails for another
 * reason (a recent write, a lock) leaves nothing recorded. An obstacle does not refuse: the priority is recorded as
 * waiting, and the confirmation says so.
 */
export async function runPriorityStart(
  deps: PriorityAppDeps,
  app: AppSession,
  input: PriorityStartInput,
): Promise<PriorityStartPayload> {
  const minutes = durationOf(input.forText, "--for");
  if (minutes < MIN_PRIORITY_MINUTES || minutes > MAX_PRIORITY_MINUTES) {
    throw new AppError(
      ErrorCode.InvalidValue,
      `--for must be from ${hoursMinutes(MIN_PRIORITY_MINUTES * MS_PER_MINUTE)} to ${hoursMinutes(MAX_PRIORITY_MS)}.`,
    );
  }
  const stopAtPercent = stopAtOf(input.stopAtText);
  const { runtime } = deps;
  const { paths, swapper, touchesReal } = runtime.context();
  const clock = runtime.app.clock;
  const stored = await new AutoConfigStore(paths.autoConfigFile).load();
  // No auto.json is the built-in default, which is on; a file that turned it off still wins.
  const config = effectiveAutoConfig(stored);
  if (!isUnattendedAllowed(stored)) {
    throw new AppError(
      ErrorCode.NotAuthorized,
      "A priority needs automatic swapping to be on. Turn it on first (cca auto enable). Nothing was done.",
    );
  }
  const snapshot = await new AccountSource(paths).load();
  const view = snapshot.views.find((entry) => entry.account.id === input.id);
  if (view === undefined) throw new AppError(ErrorCode.UnknownAccount, `Unknown account "${input.id}".`);
  if (view.vault === null) {
    throw new AppError(
      ErrorCode.NoLogin,
      `Account ${input.id} has no stored login, so it cannot take the slot. Sign in to it first.`,
    );
  }
  if (view.identityIssue !== null) {
    throw new AppError(ErrorCode.IdentityMismatch, view.identityIssue.reason);
  }
  const label = labelOf(snapshot.views, input.id);
  const now = clock.now();
  const until = new Date(now.getTime() + minutes * MS_PER_MINUTE);
  const inSlot = snapshot.state.activeAccountId === input.id;

  let waiting: PriorityWaiting | null = null;
  if (!inSlot) {
    const open = await discoverOpenFolders(deps.commands, deps.platform);
    const { policy } = await new PolicyStore(paths.policyFile).load();
    waiting = enterObstacle(
      {
        config,
        views: snapshot.views,
        activeAccountId: snapshot.state.activeAccountId,
        usage: new Map(),
        policy,
        reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
        now,
        userHome: paths.userHome,
        folders: open.folders,
        foldersUnknown: open.unknown,
      },
      view,
      label,
      await isGuardPaused(paths),
    );
    if (waiting === null) {
      const plan = await swapper.plan(input.id);
      const failure = errorOfSwapReport(plan);
      if (failure !== null) throw failure;
    }
  }

  const store = new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
  const previous = (await store.load()).priority;
  const zone = deps.timeZone ?? DEFAULT_TIME_ZONE;
  const summary = summaryOf({
    label,
    minutes,
    now,
    until,
    zone,
    inSlot,
    waiting,
    stopAtPercent,
    replacing:
      previous === null
        ? null
        : {
            label: labelOf(snapshot.views, previous.accountId),
            left: Math.max(0, Date.parse(previous.until) - now.getTime()),
          },
  });

  let confirmation: ConfirmationRecord | null = null;
  if (app.appMode) {
    confirmation = await app.confirm({ action: ConfirmAction.PriorityStart, summary });
  } else if (!inSlot && waiting === null) {
    const refusal = await runtime.terminalConsent(
      touchesReal,
      { live: input.live },
      "swaps the active account and keeps it in the slot for the priority",
      process.stderr,
    );
    if (refusal !== null) throw refusal;
  }
  if (
    confirmation !== null &&
    (await swapper.loadState()).activeAccountId !== snapshot.state.activeAccountId
  ) {
    throw new AppError(
      ErrorCode.StateChanged,
      "The accounts changed while waiting for the confirmation. Nothing was changed; ask again.",
    );
  }

  const origin: OriginName = app.appMode ? Origin.App : Origin.ManualSwap;
  let swap: PriorityStartPayload["swap"] = null;
  if (!inSlot && waiting === null) {
    const report = await swapPatiently(swapper, input.id, { waitMs: 0, origin });
    const failure = errorOfSwapReport(report);
    if (failure !== null) throw failure;
    swap = { outcome: report.outcome, from: report.from, to: report.to, journalId: report.journalId };
  }

  const startedAt = clock.now();
  const state: PriorityState = {
    accountId: input.id,
    startedAt: startedAt.toISOString(),
    until: until.toISOString(),
    stopAtPercent,
    phase: waiting === null ? PriorityPhase.Holding : PriorityPhase.Waiting,
    phaseSince: startedAt.toISOString(),
    waiting,
    relayingTo: null,
    returnAt: null,
    origin,
  };
  const replaced = await store.start(state, startedAt);
  const events = new EventLog(paths.eventsFile);
  try {
    if (replaced !== null) {
      await events.append(
        eventOf(
          startedAt,
          EventType.PriorityEnded,
          {
            action: "ended",
            reason: PriorityEndReason.Replaced,
            from: replaced.accountId,
            to: input.id,
            message: `The priority of ${labelOf(snapshot.views, replaced.accountId)} was replaced by the priority of ${label}.`,
          },
          origin,
        ),
      );
    }
    await events.append(
      eventOf(
        startedAt,
        EventType.PriorityStarted,
        {
          action: state.phase,
          reason: replaced === null ? "started" : "replaced",
          from: snapshot.state.activeAccountId,
          to: input.id,
          until: state.until,
          message: `Priority of ${label} until ${state.until}.`,
        },
        origin,
      ),
    );
  } catch {
    // The priority is recorded; a failed event line must not undo it.
  }
  if (confirmation !== null) {
    await recordAppAction(paths, clock, {
      action: "priority-start",
      reason: `${input.id} ${hoursMinutes(minutes * MS_PER_MINUTE)}`,
      message: `Priority of ${label} for ${hoursMinutes(minutes * MS_PER_MINUTE)}`,
      confirmation,
    });
  }
  const status = await priorityStatus({ paths, clock });
  return { ...status, replaced: replaced?.accountId ?? null, swap };
}

function summaryOf(facts: {
  readonly label: string;
  readonly minutes: number;
  readonly now: Date;
  readonly until: Date;
  readonly zone: string;
  readonly inSlot: boolean;
  readonly waiting: PriorityWaiting | null;
  readonly stopAtPercent: number;
  readonly replacing: { readonly label: string; readonly left: number } | null;
}): string {
  const { label } = facts;
  const lines = [
    `Prioritize ${label} for ${hoursMinutes(facts.minutes * MS_PER_MINUTE)}? Starts now, ends at ${formatInstant(facts.until, facts.zone)}.`,
  ];
  if (facts.waiting !== null) {
    lines.push(`It cannot take the slot yet, so the priority waits: ${facts.waiting.detail}.`);
  } else if (!facts.inSlot) {
    lines.push(`${label} takes the slot now.`);
  }
  const limit =
    facts.stopAtPercent >= DEFAULT_STOP_AT_PERCENT
      ? "until its 5 h window is full or the week runs out"
      : `until its 5 h window reaches ${facts.stopAtPercent}% or the week runs out`;
  lines.push(
    `While it lasts, ${label} stays in use ${limit}; the usual limit does not apply to it.`,
    "If the 5 h window fills before the end, the normal rule uses another account and the priority comes back when the window reopens.",
    "It ends at the deadline, or earlier if the week runs out or the login stops working.",
  );
  if (facts.replacing !== null) {
    lines.push(
      `This replaces the priority of ${facts.replacing.label} (${hoursMinutes(facts.replacing.left)} left).`,
    );
  }
  return lines.join(" ");
}

/** `cca priority stop`: ends the priority without confirmation and without swapping back. Nothing to stop is not an error. */
export async function runPriorityStop(deps: PriorityAppDeps, app: AppSession): Promise<PriorityEndPayload> {
  const { runtime } = deps;
  const { paths } = runtime.context();
  const clock = runtime.app.clock;
  const store = new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
  const now = clock.now();
  const origin: OriginName = app.appMode ? Origin.App : Origin.ManualSwap;
  const current = (await store.load()).priority;
  const ended =
    current === null ? null : await store.end(PriorityEndReason.Cancelled, now, identityOf(current));
  if (ended !== null) {
    try {
      await new EventLog(paths.eventsFile).append(
        eventOf(
          now,
          EventType.PriorityEnded,
          {
            action: "ended",
            reason: PriorityEndReason.Cancelled,
            from: ended.accountId,
            to: null,
            message: `The priority of ${ended.accountId} was stopped (cancelled).`,
          },
          origin,
        ),
      );
    } catch {
      // The priority is over; a failed event line must not undo it.
    }
    if (app.appMode) {
      await recordAppAction(paths, clock, {
        action: "priority-stop",
        reason: ended.accountId,
        message: `Priority of ${ended.accountId} stopped`,
      });
    }
  }
  const status = await priorityStatus({ paths, clock });
  return {
    ...status,
    ended: ended === null ? null : { accountId: ended.accountId, reason: PriorityEndReason.Cancelled },
  };
}

/** `cca priority extend --by hh:mm`: moves the end later, never past 72 h from now. */
export async function runPriorityExtend(
  deps: PriorityAppDeps,
  app: AppSession,
  byText: string,
): Promise<PriorityStatus> {
  const minutes = durationOf(byText, "--by");
  if (minutes < 1) throw new AppError(ErrorCode.InvalidValue, "--by must be more than 00:00.");
  const { runtime } = deps;
  const { paths } = runtime.context();
  const clock = runtime.app.clock;
  const store = new PriorityStore(paths.priorityFile, paths.priorityLastEndFile);
  const now = clock.now();
  const { priority } = await store.load();
  if (priority === null) throw new AppError(ErrorCode.Failed, "There is no priority to extend.");
  if (Date.parse(priority.until) <= now.getTime()) {
    throw new AppError(ErrorCode.Failed, "The priority already reached its end; start a new one.");
  }
  const until = new Date(Date.parse(priority.until) + minutes * MS_PER_MINUTE);
  if (until.getTime() - now.getTime() > MAX_PRIORITY_MS) {
    throw new AppError(
      ErrorCode.InvalidValue,
      `A priority cannot end more than ${hoursMinutes(MAX_PRIORITY_MS)} from now.`,
    );
  }
  const next = await store.setUntil(identityOf(priority), until.toISOString());
  if (next === null) {
    throw new AppError(
      ErrorCode.StateChanged,
      "The priority changed meanwhile. Nothing was changed; ask again.",
    );
  }
  if (app.appMode) {
    await recordAppAction(paths, clock, {
      action: "priority-extend",
      reason: `${priority.accountId} +${hoursMinutes(minutes * MS_PER_MINUTE)}`,
      message: `Priority of ${priority.accountId} extended by ${hoursMinutes(minutes * MS_PER_MINUTE)}`,
    });
  }
  return priorityStatus({ paths, clock });
}
