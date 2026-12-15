import type { AutoConfig } from "../auto/auto-config.js";
import {
  type AutoConfigStore,
  BURN_EXPIRING_ENV,
  burnExpiringFromEnv,
  effectiveAutoConfig,
  withEnvOverrides,
} from "../auto/auto-config.js";
import { labelOf } from "../auto/messages.js";
import { readAutoModes } from "../auto/modes-store.js";
import { Origin } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort, UsageSample } from "../core/types.js";
import { readHealth } from "../guard/watchdog.js";
import { AccountSource } from "../integration/account-source.js";
import { EventLog, EventType } from "../integration/events.js";
import { type AccountView, type IdentityIssue, isAnthropicMeasurable } from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { blockState, bothWindowsMeasured, headroomPercent } from "../meter/usage-math.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import type { Notifier } from "../notify/notifier.js";
import type { AskRequest, AskResult } from "../notify/os-channel.js";
import { NotifyKind, resolveNotifySettings } from "../notify/settings.js";
import { SwapOutcome, VaultState } from "../swap/constants.js";
import { swapPatiently } from "../swap/patient-swap.js";
import type { HotSwapper, SwapReport } from "../swap/swapper.js";
import type { ToolDefinition, ToolResult } from "./server.js";

/** At or above this the active account is in an emergency: a destination needs only the emergency headroom. */
const EMERGENCY_PERCENT = 99;
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;
/** Longest a swap tool call keeps retrying while open sessions write the slot. */
const DEFAULT_WAIT_SECONDS = 60;
const MAX_WAIT_SECONDS = 120;
/** At most this many swaps asked through the MCP server in `RATE_WINDOW_MINUTES`: a loop of an agent cannot flip accounts. */
const MAX_SWAPS_PER_WINDOW = 3;
const RATE_WINDOW_MINUTES = 10;
const MAX_REQUESTER_LENGTH = 80;
/** At most this many dialogs in `RATE_WINDOW_MINUTES`: a loop of an agent cannot bury the owner in windows. */
const MAX_DIALOGS_PER_WINDOW = 5;
const MAX_QUESTION_LENGTH = 600;

export interface CcaToolsDeps {
  readonly paths: CcaPaths;
  readonly swapper: HotSwapper;
  readonly clock: ClockPort;
  readonly meterRunner: ProcessRunner;
  readonly claudeCommand: string;
  readonly timeZone: string;
  readonly configStore: AutoConfigStore;
  /** Tells the owner about every swap. */
  readonly notifier: Notifier;
  /**
   * Shows a dialog on the owner's desktop and returns the button pressed (`cca_ask_owner`). Absent = the tool is not
   * offered (no desktop channel on this machine).
   */
  readonly ask?: (request: AskRequest) => Promise<AskResult>;
  /** Tests only: replaces the wait between attempts. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Environment overrides of auto.json (CCA_AUTO_BURN_EXPIRING); absent = none. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface AccountReport {
  readonly id: string;
  readonly label: string;
  readonly active: boolean;
  readonly inVault: boolean;
  /** The live measurement worked, which also proves the account's login is valid. */
  readonly measured: boolean;
  readonly loginValid: boolean;
  readonly fiveHourPercent: number | null;
  readonly fiveHourResetsAt: string | null;
  readonly weeklyPercent: number | null;
  readonly weeklyResetsAt: string | null;
  readonly blocked: boolean;
  readonly headroomPercent: number | null;
  /** The folder is logged in as another account than the registered one; null = no such problem. */
  readonly identityIssue: IdentityIssue | null;
  /** null = it can receive the slot; otherwise why not. */
  readonly ineligibleReason: string | null;
  readonly failures: readonly string[];
}

interface Assessment {
  readonly accounts: readonly AccountReport[];
  readonly views: readonly AccountView[];
  readonly config: AutoConfig;
  readonly activeId: string | null;
}

function asText(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function ineligibility(
  view: AccountView,
  sample: UsageSample,
  measured: boolean,
  activeView: AccountView | undefined,
  config: AutoConfig,
  now: Date,
  emergency: boolean,
  excludedFromAuto: boolean,
): string | null {
  if (activeView !== undefined && view.account.id === activeView.account.id)
    return "it is the active account";
  if (excludedFromAuto) return "the owner turned automatic swapping off for it";
  if (view.identityIssue !== null) return view.identityIssue.reason;
  if (view.vault === null) return "it is not in the vault";
  const activeHash = activeView?.account.accountHash ?? null;
  if (activeHash !== null && view.account.accountHash === activeHash) {
    return "it is the same real account as the active one";
  }
  if (!measured) return "its usage could not be measured now (login expired or not working)";
  if (!bothWindowsMeasured(sample)) return "the 5 h or the weekly usage was not measured";
  if (blockState(sample, now).blocked) return "it is blocked by a usage limit";
  if (view.vault.copyObsolete && view.vault.state === VaultState.Parked) {
    return "the vault copy may be stale; log into it once to refresh the copy";
  }
  const headroom = headroomPercent(sample, now) ?? 0;
  // With the active account blocked or at 99%, any measured headroom of the emergency floor will do.
  const minimum = emergency
    ? config.emergencySlackPercent
    : Math.max(config.minCandidateSlackPercent, 100 - config.thresholdPercent);
  if (headroom < minimum) return `headroom of ${Math.round(headroom)}% is below the ${minimum}% required`;
  return null;
}

/** The tools an agent uses to read the accounts and swap the slot without the interactive confirmation. */
export function createCcaTools(deps: CcaToolsDeps): ToolDefinition[] {
  async function assess(): Promise<Assessment> {
    const config = withEnvOverrides(effectiveAutoConfig(await deps.configStore.load()), deps.env ?? {});
    const snapshot = await new AccountSource(deps.paths).load();
    const excludedFromAuto = new Set((await readAutoModes(deps.paths)).modes.excludedAccounts);
    const blocked = new Set(
      snapshot.views.filter((view) => !view.runnableNow).map((view) => view.account.id),
    );
    const meter = createDefaultMeter({
      paths: deps.paths,
      clock: deps.clock,
      runner: deps.meterRunner,
      claudeCommand: deps.claudeCommand,
      timeZone: deps.timeZone,
      commandApplies: (account) => !blocked.has(account.id),
    });
    const measurable = snapshot.views.filter(isAnthropicMeasurable).map((view) => view.account);
    const readings = await meter.measure(measurable, {
      live: true,
      fresh: true,
      identity: snapshot.liveHashes,
    });
    const now = deps.clock.now();
    const activeId = snapshot.state.activeAccountId;
    const activeView = snapshot.views.find((view) => view.account.id === activeId);
    const activeSample = readings.find((entry) => entry.accountId === activeId);
    const activeNow = activeSample?.measured
      ? Math.max(activeSample.sample.fiveHourPercent ?? 0, activeSample.sample.weeklyPercent ?? 0)
      : 0;
    const emergency =
      activeSample?.measured === true &&
      (blockState(activeSample.sample, now).blocked || activeNow >= EMERGENCY_PERCENT);
    const accounts = snapshot.views.flatMap((view): AccountReport[] => {
      const reading = readings.find((entry) => entry.accountId === view.account.id);
      if (reading === undefined && view.identityIssue === null) return [];
      if (reading === undefined) {
        // Not measured on purpose (the folder is logged in as another account): listed, never eligible.
        return [
          {
            id: view.account.id,
            label: labelOf(snapshot.views, view.account.id),
            active: false,
            inVault: view.vault !== null,
            measured: false,
            loginValid: false,
            fiveHourPercent: null,
            fiveHourResetsAt: null,
            weeklyPercent: null,
            weeklyResetsAt: null,
            blocked: false,
            headroomPercent: null,
            identityIssue: view.identityIssue,
            ineligibleReason: view.identityIssue?.reason ?? null,
            failures: [],
          },
        ];
      }
      const sample = reading.sample;
      return [
        {
          id: view.account.id,
          label: labelOf(snapshot.views, view.account.id),
          active: view.account.id === activeId,
          inVault: view.vault !== null,
          measured: reading.measured,
          loginValid: reading.measured,
          fiveHourPercent: sample.fiveHourPercent,
          fiveHourResetsAt: sample.fiveHourResetsAt,
          weeklyPercent: sample.weeklyPercent,
          weeklyResetsAt: sample.weeklyResetsAt,
          blocked: reading.measured && blockState(sample, now).blocked,
          headroomPercent: reading.measured ? headroomPercent(sample, now) : null,
          identityIssue: view.identityIssue,
          ineligibleReason: ineligibility(
            view,
            sample,
            reading.measured,
            activeView,
            config,
            now,
            emergency,
            excludedFromAuto.has(view.account.id),
          ),
          failures: reading.failures,
        },
      ];
    });
    return { accounts, views: snapshot.views, config, activeId };
  }

  /** Best destination: most headroom in its tightest window; ties by id so the answer is stable. */
  function best(accounts: readonly AccountReport[]): AccountReport | undefined {
    return accounts
      .filter((account) => account.ineligibleReason === null)
      .sort((a, b) => (b.headroomPercent ?? 0) - (a.headroomPercent ?? 0) || a.id.localeCompare(b.id))[0];
  }

  async function swapsInWindow(): Promise<number> {
    const since = deps.clock.now().getTime() - RATE_WINDOW_MINUTES * MS_PER_MINUTE;
    const records = await deps.swapper.listJournal();
    return records.filter(
      (record) =>
        record.requestedBy !== null &&
        record.outcome === SwapOutcome.Committed &&
        Date.parse(record.startedAt) >= since,
    ).length;
  }

  function requesterOf(args: Readonly<Record<string, unknown>>): string | null {
    const raw = typeof args.requestedBy === "string" ? args.requestedBy.trim() : "";
    if (raw === "") return null;
    return raw.replace(/[^\w .:@/-]/g, "_").slice(0, MAX_REQUESTER_LENGTH);
  }

  function percentText(percent: number | null): string {
    return percent === null ? "?" : `${Math.round(percent)}%`;
  }

  async function tell(text: string): Promise<void> {
    try {
      await deps.notifier.send(text, NotifyKind.Swap);
    } catch {
      // The swap stays: the journal records who asked. A failed message is not worth undoing it.
    }
  }

  function waitMsOf(args: Readonly<Record<string, unknown>>): number {
    const seconds = typeof args.waitSeconds === "number" ? args.waitSeconds : DEFAULT_WAIT_SECONDS;
    return Math.min(Math.max(seconds, 0), MAX_WAIT_SECONDS) * MS_PER_SECOND;
  }

  const requestedBy = {
    type: "string",
    description:
      "Who is asking: the agent or session name. Written to the swap journal and sent to the owner.",
  };

  const status: ToolDefinition = {
    name: "cca_status",
    description:
      "Measures every Claude Code account now (5 h and weekly usage, headroom, whether the login works) and shows which one is active and which could receive the slot. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(): Promise<ToolResult> {
      const result = await assess();
      return {
        text: asText({
          activeAccountId: result.activeId,
          thresholdPercent: result.config.thresholdPercent,
          accounts: result.accounts,
          health: await readHealth(deps.paths, result.config, deps.clock.now()),
        }),
      };
    },
  };

  const recommend: ToolDefinition = {
    name: "cca_recommend",
    description:
      "Measures every account now and recommends the best one to swap to: registered in the vault, valid login, measured in both the 5 h and the weekly window, with real headroom. Read-only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(): Promise<ToolResult> {
      const result = await assess();
      const pick = best(result.accounts);
      return {
        text: asText({
          activeAccountId: result.activeId,
          recommended: pick === undefined ? null : pick.id,
          headroomPercent: pick?.headroomPercent ?? null,
          candidates: result.accounts
            .filter((account) => !account.active)
            .map((account) => ({ id: account.id, ineligibleReason: account.ineligibleReason })),
        }),
      };
    },
  };

  const swap: ToolDefinition = {
    name: "cca_swap",
    description:
      "Swaps the Claude Code account of the default slot without the interactive confirmation. It only swaps to a registered account that was measured now, has a working login and real headroom in both the 5 h and the weekly window (otherwise it refuses and says why); it backs up the slot, verifies the identity, writes who asked into the journal and tells the owner on WhatsApp. Omit `to` to take the recommended account. Use dryRun to see the plan. Open sessions keep running and pick the new account on their next message.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Account id to enter; omit for the recommended one." },
        requestedBy,
        dryRun: { type: "boolean", description: "Only show the plan; change nothing." },
        waitSeconds: {
          type: "number",
          description: `How long to keep retrying while open sessions write the slot (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}).`,
        },
      },
      required: ["requestedBy"],
      additionalProperties: false,
    },
    async run(args): Promise<ToolResult> {
      const requester = requesterOf(args);
      if (requester === null) return { text: "requestedBy is required: say who is asking.", isError: true };
      const result = await assess();
      const wanted = typeof args.to === "string" && args.to !== "" ? args.to : undefined;
      const target =
        wanted === undefined
          ? best(result.accounts)
          : result.accounts.find((account) => account.id === wanted);
      if (target === undefined) {
        return {
          text:
            wanted === undefined
              ? "No account has real headroom in both windows; nothing was swapped."
              : `Unknown account: ${wanted}.`,
          isError: true,
        };
      }
      if (target.active) {
        return {
          text: asText({
            outcome: SwapOutcome.Noop,
            to: target.id,
            messages: [`${target.id} is already the active account; nothing was changed.`],
          }),
        };
      }
      if (target.ineligibleReason !== null) {
        return {
          text: `Refused: ${target.id} cannot receive the slot because ${target.ineligibleReason}.`,
          isError: true,
        };
      }
      if (args.dryRun === true) {
        const plan = await deps.swapper.plan(target.id);
        return {
          text: asText({ dryRun: true, to: target.id, plan: plan.plan ?? [], messages: plan.messages }),
        };
      }
      if ((await swapsInWindow()) >= MAX_SWAPS_PER_WINDOW) {
        return {
          text: `Refused: ${MAX_SWAPS_PER_WINDOW} swaps were already asked through the MCP server in the last ${RATE_WINDOW_MINUTES} minutes. Ask the owner.`,
          isError: true,
        };
      }
      const from = result.accounts.find((account) => account.active);
      const report = await swapPatiently(deps.swapper, target.id, {
        waitMs: waitMsOf(args),
        urgent: true,
        requestedBy: requester,
        origin: Origin.Agent,
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      });
      return finish(report, requester, from, target, "swap");
    },
  };

  const undo: ToolDefinition = {
    name: "cca_undo",
    description:
      "Undoes the last swap (goes back to the account that was left), with the same backup and identity checks. Writes who asked into the journal and tells the owner on WhatsApp.",
    inputSchema: {
      type: "object",
      properties: {
        requestedBy,
        waitSeconds: {
          type: "number",
          description: "How long to keep retrying while open sessions write the slot.",
        },
      },
      required: ["requestedBy"],
      additionalProperties: false,
    },
    async run(args): Promise<ToolResult> {
      const requester = requesterOf(args);
      if (requester === null) return { text: "requestedBy is required: say who is asking.", isError: true };
      const report = await deps.swapper.undo({
        urgent: true,
        requestedBy: requester,
        waitMs: waitMsOf(args),
      });
      return finish(report, requester, undefined, undefined, "undo");
    },
  };

  /** The settings an agent may read and change: non-destructive ones, each a boolean. Nothing that authorizes or swaps. */
  const SETTINGS = ["burnExpiring"] as const;

  const setting: ToolDefinition = {
    name: "cca_setting",
    description:
      "Reads or changes an auto-swap setting. Only burnExpiring (true = the account whose week is about to reset is used up to its limit, ignoring the threshold; on by default). It only takes effect while the switch weekExpiryEnabled (use the week that is about to expire, on by default) is on; the answer shows both. Omit value to read; to change it, pass value and requestedBy (the change is journaled and the owner is told). It never authorizes auto-swap and cannot change any other setting.",
    inputSchema: {
      type: "object",
      properties: {
        setting: { type: "string", enum: [...SETTINGS], description: "The setting to read or change." },
        value: { type: "boolean", description: "The new value. Omit to just read." },
        requestedBy,
      },
      required: ["setting"],
      additionalProperties: false,
    },
    async run(args): Promise<ToolResult> {
      if (args.setting !== "burnExpiring") {
        return {
          text: `Unknown setting. The settings an agent may use: ${SETTINGS.join(", ")}.`,
          isError: true,
        };
      }
      const stored = effectiveAutoConfig(await deps.configStore.load());
      const weekExpiryEnabled = (await readAutoModes(deps.paths)).modes.weekExpiryEnabled;
      const reply = (value: boolean): ToolResult => {
        const forced = burnExpiringFromEnv(deps.env ?? {});
        return {
          text: asText({
            setting: "burnExpiring",
            value,
            effective: forced ?? value,
            weekExpiryEnabled,
            ...(forced !== null && forced !== value ? { overriddenBy: BURN_EXPIRING_ENV } : {}),
          }),
        };
      };
      if (args.value === undefined) return reply(stored.burnExpiring);
      if (typeof args.value !== "boolean") return { text: "value must be true or false.", isError: true };
      const requester = requesterOf(args);
      if (requester === null)
        return { text: "requestedBy is required to change a setting: say who is asking.", isError: true };
      // Only this field: enabled, unattended and authorizedBy stay exactly as they were (with no file, the default: on, by "default").
      await deps.configStore.save({ ...stored, burnExpiring: args.value });
      const message = `Setting burnExpiring changed to ${args.value} by an agent (${requester}).`;
      try {
        await new EventLog(deps.paths.eventsFile).append({
          version: 1,
          at: deps.clock.now().toISOString(),
          type: EventType.ConfigChange,
          action: "set",
          reason: `burnExpiring=${args.value}`,
          from: null,
          to: null,
          folder: "",
          thresholdPercent: stored.thresholdPercent,
          fiveHourPercent: null,
          blocked: false,
          applied: true,
          message,
          unattended: false,
          origin: Origin.Agent,
        });
      } catch {
        // The journal is a record: the change stands even if it could not be written.
      }
      await tell(
        `${message} To undo: ask cca_setting with value ${!args.value}, or cca auto config --${args.value ? "no-" : ""}burn-expiring in the terminal.`,
      );
      return reply(args.value);
    },
  };

  async function finish(
    report: SwapReport,
    requester: string,
    from: AccountReport | undefined,
    target: AccountReport | undefined,
    kind: "swap" | "undo",
  ): Promise<ToolResult> {
    const committed = report.outcome === SwapOutcome.Committed;
    const succeeded = committed || report.outcome === SwapOutcome.Noop;
    const views = (await new AccountSource(deps.paths).load()).views;
    const fromLabel = labelOf(views, report.from ?? from?.id ?? "?");
    const toLabel = labelOf(views, report.to ?? target?.id ?? "?");
    if (committed) {
      const detail =
        target === undefined
          ? ""
          : ` ${toLabel} was at ${percentText(target.fiveHourPercent)} (5 h) and ${percentText(target.weeklyPercent)} (week).`;
      await tell(
        `Account ${kind === "undo" ? "swap undone" : "swapped"} by an agent (${requester}): ${fromLabel} -> ${toLabel}.${detail} Journal ${report.journalId ?? "?"}. To go back: ask for cca_undo, or cca swap --undo --live in the terminal.`,
      );
    } else if (!succeeded) {
      await tell(
        `An agent (${requester}) asked to ${kind} the Claude Code account and it did not happen (${report.outcome}). Nothing was lost; details in cca swap-log.`,
      );
    }
    return {
      text: asText({
        outcome: report.outcome,
        from: report.from,
        to: report.to,
        journalId: report.journalId,
        messages: report.messages,
      }),
      ...(succeeded ? {} : { isError: true }),
    };
  }

  const dialogTimes: number[] = [];
  let dialogOpen = false;

  const askOwner: ToolDefinition = {
    name: "cca_ask_owner",
    description:
      "Asks the owner a question in a dialog on their computer (macOS dialog, Windows dialog through WSL, zenity or kdialog on Linux) with one to three buttons, and returns the button pressed. Use it only for a decision that needs the owner and when no other channel answers. No answer (status timeout, dismissed or unavailable: nobody there, window closed, no graphical session) is a normal result: do not assume a default, and do not ask again in a loop. One dialog at a time, at most five in ten minutes. The text and the button labels are shown as plain text; never put secrets in them.",
    inputSchema: {
      type: "object",
      properties: {
        requestedBy,
        question: { type: "string", description: `The question, up to ${MAX_QUESTION_LENGTH} characters.` },
        buttons: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 3,
          description: "One to three short button labels, all different.",
        },
        timeoutSeconds: {
          type: "number",
          description:
            "How long the dialog waits for an answer; default and maximum come from notify.dialogTimeoutSeconds.",
        },
      },
      required: ["requestedBy", "question", "buttons"],
      additionalProperties: false,
    },
    async run(args): Promise<ToolResult> {
      const requester = requesterOf(args);
      if (requester === null) return { text: "requestedBy is required: say who is asking.", isError: true };
      const ask = deps.ask;
      if (ask === undefined)
        return { text: asText({ status: "unavailable", answer: null, detail: "no desktop channel" }) };
      const question = typeof args.question === "string" ? args.question : "";
      const buttons = Array.isArray(args.buttons)
        ? args.buttons.filter((button): button is string => typeof button === "string")
        : [];
      const config = effectiveAutoConfig(await deps.configStore.load().catch(() => null));
      const settings = resolveNotifySettings(config.notify);
      if (settings.channel === "whatsapp" || settings.channel === "none") {
        return {
          text: asText({
            status: "unavailable",
            answer: null,
            detail: `dialogs are off: notify.channel is "${settings.channel}"`,
          }),
        };
      }
      const now = deps.clock.now().getTime();
      while (dialogTimes.length > 0 && now - (dialogTimes[0] ?? now) > RATE_WINDOW_MINUTES * MS_PER_MINUTE) {
        dialogTimes.shift();
      }
      if (dialogOpen || dialogTimes.length >= MAX_DIALOGS_PER_WINDOW) {
        return {
          text: asText({ status: "unavailable", answer: null, detail: "too many dialogs; try again later" }),
        };
      }
      const asked =
        typeof args.timeoutSeconds === "number" ? args.timeoutSeconds : settings.dialogTimeoutSeconds;
      const timeoutSeconds = Math.min(Math.max(asked, 1), settings.dialogTimeoutSeconds);
      dialogOpen = true;
      dialogTimes.push(now);
      try {
        const result = await ask({
          text: `${requester} asks:\n${question.slice(0, MAX_QUESTION_LENGTH)}`,
          buttons,
          timeoutSeconds,
        });
        return { text: asText(result) };
      } finally {
        dialogOpen = false;
      }
    },
  };

  return deps.ask === undefined
    ? [status, recommend, swap, undo, setting]
    : [status, recommend, swap, undo, setting, askOwner];
}
