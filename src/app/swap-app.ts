import { labelOf } from "../auto/messages.js";
import { endPriorityAfterManualSwap, endsPriorityNote } from "../auto/priority-manual-swap.js";
import type { SwapRuntime } from "../cli/swap-commands.js";
import { ErrorCode } from "../core/error-codes.js";
import { Origin } from "../core/origin.js";
import { AccountSource } from "../integration/account-source.js";
import { SwapOutcome } from "../swap/constants.js";
import { swapPatiently } from "../swap/patient-swap.js";
import type { PlanLine, SwapReport } from "../swap/swapper.js";
import { recordAppAction } from "./audit.js";
import { ConfirmAction, type ConfirmationRecord } from "./confirmation.js";
import { AppError, errorOfSwapReport } from "./errors.js";
import { OUTPUT_VERSION } from "./protocol.js";
import type { AppSession } from "./session.js";

const MS_PER_SECOND = 1000;

export interface StructuredSwapInput {
  readonly id: string | undefined;
  readonly undo: boolean;
  readonly dryRun: boolean;
  readonly restore: boolean;
  readonly waitSeconds: number;
  readonly live: boolean;
  /** The text of `--recent-window-ms`, checked here. */
  readonly recentWindowMsText?: string;
}

/** `--recent-window-ms`: a whole number of milliseconds, zero or more; null for anything else (empty, NaN, 1.5, -1). */
export function parseRecentWindowMs(text: string): number | null {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 0 ? value : null;
}

/** The answer of `cca swap --json`: the same object the MCP server returns, plus `version`. */
export interface SwapPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly outcome: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly journalId: string | null;
  readonly messages: readonly string[];
  readonly dryRun?: true;
  readonly plan?: readonly PlanLine[];
  readonly [key: string]: unknown;
}

function payloadOf(
  report: SwapReport,
  extra: Partial<Pick<SwapPayload, "dryRun" | "plan">> = {},
): SwapPayload {
  return {
    version: OUTPUT_VERSION,
    outcome: report.outcome,
    from: report.from,
    to: report.to,
    journalId: report.journalId,
    messages: report.messages,
    ...extra,
  };
}

/**
 * `cca swap [<id>] [--undo] [--dry-run]` with `--json` or `--events jsonl`.
 *
 * - `--dry-run` only plans. Nothing is asked, nothing changes.
 * - In the app mode (`--events jsonl`) the owner's consent comes from the app (the `confirm-required` event), always
 *   before the swap lock is taken; the swap is journaled with origin `app`.
 * - With `--json` alone the terminal rules stay exactly as they are (`--live`, an interactive terminal, the typed
 *   word on the real login); the question goes to stderr so stdout is one JSON document.
 *
 * The confirmation is asked before anything is touched, so a refusal changes nothing; for an undo it is also checked
 * afterwards that the swap being undone is still the one that was described.
 */
export async function runStructuredSwap(
  runtime: SwapRuntime,
  app: AppSession,
  input: StructuredSwapInput,
): Promise<SwapPayload> {
  if (input.restore) {
    throw new AppError(ErrorCode.InvalidInput, "--restore is a terminal command; it is not offered to apps.");
  }
  if (!Number.isFinite(input.waitSeconds) || input.waitSeconds < 0) {
    throw new AppError(ErrorCode.InvalidValue, "--wait must be a number of seconds, zero or more");
  }
  if (input.undo && input.dryRun) {
    throw new AppError(
      ErrorCode.InvalidInput,
      "--undo and --dry-run cannot be combined: --undo would really undo the last swap.",
    );
  }
  let recentWindowMs: number | undefined;
  if (input.recentWindowMsText !== undefined) {
    const parsed = parseRecentWindowMs(input.recentWindowMsText);
    if (parsed === null) {
      throw new AppError(
        ErrorCode.InvalidValue,
        "--recent-window-ms must be a whole number of milliseconds, zero or more.",
      );
    }
    if (app.appMode && parsed < runtime.minRecentWindowMs) {
      throw new AppError(
        ErrorCode.InvalidValue,
        `In the app mode --recent-window-ms cannot be below ${runtime.minRecentWindowMs}: the check that something wrote the login a moment ago cannot be switched off.`,
      );
    }
    recentWindowMs = parsed;
  }
  const { swapper, touchesReal, paths } = runtime.context(recentWindowMs);
  const clock = runtime.app.clock;
  const snapshot = await new AccountSource(paths).load();
  const label = (id: string | null): string => (id === null ? "no account" : labelOf(snapshot.views, id));

  const consent = async (
    action: (typeof ConfirmAction)[keyof typeof ConfirmAction],
    summary: string,
  ): Promise<ConfirmationRecord | null> => {
    if (app.appMode) return app.confirm({ action, summary });
    const refusal = await runtime.terminalConsent(
      touchesReal,
      { live: input.live },
      "swaps the active account",
      process.stderr,
    );
    if (refusal !== null) throw refusal;
    return null;
  };

  const finish = async (
    report: SwapReport,
    confirmation: ConfirmationRecord | null,
  ): Promise<SwapPayload> => {
    const failure = errorOfSwapReport(report);
    if (failure !== null) throw failure;
    if (confirmation !== null && report.outcome === SwapOutcome.Committed) {
      await recordAppAction(paths, clock, {
        action: input.undo ? "undo" : "swap",
        reason: `${report.from ?? "-"}->${report.to ?? "-"}`,
        message: `Swap ${report.from ?? "-"} -> ${report.to ?? "-"} journal ${report.journalId ?? "-"}`,
        confirmation,
      });
    }
    // A manual swap ends the priority in force (unless it goes to the priority account). A confirmed swap that
    // committed only; the confirmation already said so.
    if (report.outcome === SwapOutcome.Committed) {
      await endPriorityAfterManualSwap(paths, clock, report.to, app.appMode ? Origin.App : Origin.ManualSwap);
    }
    return payloadOf(report);
  };

  const origin = app.appMode ? Origin.App : undefined;

  if (input.undo) {
    const last = await swapper.lastUndoable();
    const confirmation =
      last === undefined || last.from === null
        ? null
        : await consent(
            ConfirmAction.Undo,
            `Go back to ${label(last.from)}: undo the last swap, which moved from ${label(last.from)} to ${label(last.to)}.${await endsPriorityNote(paths, clock, snapshot.views, last.from)}`,
          );
    if ((await swapper.lastUndoable())?.id !== last?.id) {
      throw new AppError(
        ErrorCode.StateChanged,
        "The accounts changed while waiting for the confirmation. Nothing was changed; ask again.",
      );
    }
    return finish(await swapper.undo(origin === undefined ? {} : { origin }), confirmation);
  }

  const to = input.id;
  if (to === undefined) {
    throw new AppError(ErrorCode.InvalidInput, "Say which account to swap to: cca swap <id>.");
  }
  const known =
    snapshot.state.accounts[to] !== undefined || snapshot.registry.accounts.some((a) => a.id === to);
  if (!known) throw new AppError(ErrorCode.UnknownAccount, `Unknown account "${to}".`);
  const plan = await swapper.plan(to);
  if (input.dryRun) {
    const failure = errorOfSwapReport(plan);
    if (failure !== null) throw failure;
    return payloadOf(plan, { dryRun: true, ...(plan.plan === undefined ? {} : { plan: plan.plan }) });
  }
  const failure = errorOfSwapReport(plan);
  if (failure !== null) throw failure;
  if (plan.plan === undefined) return payloadOf(plan);
  const confirmation = await consent(
    ConfirmAction.Swap,
    `${
      plan.from === null
        ? `Switch the default Claude Code login to ${label(to)}.`
        : `Switch the default Claude Code login from ${label(plan.from)} to ${label(to)}.`
    }${await endsPriorityNote(paths, clock, snapshot.views, to)}`,
  );
  if (confirmation !== null && (await swapper.loadState()).activeAccountId !== plan.from) {
    throw new AppError(
      ErrorCode.StateChanged,
      "The accounts changed while waiting for the confirmation. Nothing was changed; ask again.",
    );
  }
  const report = await swapPatiently(swapper, to, {
    waitMs: input.waitSeconds * MS_PER_SECOND,
    ...(origin === undefined ? {} : { origin }),
  });
  return finish(report, confirmation);
}
