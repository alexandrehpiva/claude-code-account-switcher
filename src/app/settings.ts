import { createHash } from "node:crypto";
import {
  type AutoConfig,
  AutoConfigStore,
  autoConfigSchema,
  burnExpiringFromEnv,
  DEFAULT_AUTHORIZED_BY,
  DEFAULT_BURN_EXPIRING,
  defaultAutoConfig,
  effectiveAutoConfig,
  isUnattendedAllowed,
  WAKE_MODES,
  withEnvOverrides,
} from "../auto/auto-config.js";
import { forcedAutoMode } from "../auto/mode-decider.js";
import {
  AUTO_MODES,
  type AutoModes,
  defaultAutoModes,
  readAutoModes,
  updateAutoModes,
} from "../auto/modes-store.js";
import { SMART_SWAP_PARAMETERS } from "../auto/smart-swap-parameters.js";
import { weekExpiryActive } from "../auto/week-expiry.js";
import { ErrorCode } from "../core/error-codes.js";
import type { CcaPaths } from "../core/paths.js";
import type { ClockPort } from "../core/types.js";
import {
  DEFAULT_DIALOG_TIMEOUT_SECONDS,
  MAX_DIALOG_TIMEOUT_SECONDS,
  MIN_DIALOG_TIMEOUT_SECONDS,
  NOTIFY_CHANNEL_PREFERENCES,
  NotifyKind,
  resolveNotifySettings,
} from "../notify/settings.js";
import { recordAppAction } from "./audit.js";
import { plainText } from "./channel.js";
import { ConfirmAction, type ConfirmActionName, type ConfirmationRecord } from "./confirmation.js";
import { AppError } from "./errors.js";
import {
  notifyCommandSummary,
  notifyProgramProblem,
  parseNotifyCommand,
  summaryFitsInWindow,
} from "./notify-command.js";
import { OUTPUT_VERSION } from "./protocol.js";
import type { AppSession } from "./session.js";

const MAX_PERCENT = 100;
const MAX_TEXT_LENGTH = 500;
const MAX_WAKE_SESSIONS = 50;

/** `command` is a program and its arguments (a list of texts); `null` = none set. */
export type SettingValue = boolean | number | string | readonly string[] | null;
export type SettingKind = "boolean" | "number" | "integer" | "enum" | "text" | "command";

/**
 * Which values of a setting need the owner's confirmation in the app: all of them (`always`), only some, every value
 * but `null` (`unless-cleared`: clearing is always free), or none.
 */
export type ConfirmWhen = "always" | "unless-cleared" | readonly SettingValue[] | null;

export interface SettingSpec {
  readonly key: string;
  readonly group: string;
  readonly kind: SettingKind;
  readonly description: string;
  readonly min?: number;
  /** `null` in the schema output = no upper limit; absent = not a numeric limit at all. */
  readonly max?: number | null;
  /** Numbers come in whole steps of this size (the week windows: 5). */
  readonly step?: number;
  readonly values?: readonly string[];
  readonly confirmWhen: ConfirmWhen;
  /** Why a number is refused when written (checked before the range), or null; the same text as `auto enable`. */
  check?(value: number): string | null;
  /** Where the value lives: `auto.json` (absent) or `auto-modes.json`, which has its own writer. */
  readonly store?: "auto-modes";
  read(config: AutoConfig, modes: AutoModes): SettingValue;
  write(config: AutoConfig, value: SettingValue): AutoConfig;
  /** `store: "auto-modes"` only. */
  writeModes?(modes: AutoModes, value: SettingValue): AutoModes;
  /** The sentence the owner is asked to confirm, in product language. `config` is the file as it will be saved. */
  summary?(value: SettingValue, config: AutoConfig): string;
  /** Why a value is refused before anything is written, or null; may look at the machine (the folders of the PATH). */
  verify?(value: SettingValue, searchDirs: readonly string[]): Promise<string | null>;
  /** The confirmation code the app sees; absent = `settings-grant`. */
  readonly confirmAction?: ConfirmActionName;
  /** What to tell someone in a terminal, where a setting that needs the owner's button is refused. */
  readonly terminalHint?: string;
}

/** The settings are plain fields of `auto.json`: this reads one named field. */
function field(key: keyof AutoConfig): Pick<SettingSpec, "read" | "write"> {
  return {
    read: (config) => config[key] as SettingValue,
    write: (config, value) => ({ ...config, [key]: value }),
  };
}

const scalar = (
  key: keyof AutoConfig & string,
  group: string,
  kind: SettingKind,
  description: string,
  limits: { min?: number; max?: number; values?: readonly string[] } = {},
): SettingSpec => ({ key, group, kind, description, confirmWhen: null, ...limits, ...field(key) });

const AUTO_SWAP: SettingSpec = {
  key: "autoSwap",
  group: "auto-swap",
  kind: "boolean",
  description:
    "Lets cca swap the account of the default login by itself, without you present (the same as cca auto enable / disable). On by default: it swaps when the account in use nears its limit. Turning it off is always allowed.",
  confirmWhen: [true],
  read: (config) => isUnattendedAllowed(config),
  write: (config, value) => ({
    ...config,
    enabled: value === true,
    unattended: value === true,
    // Turned off, the file no longer says "on by default": nothing is recorded as authorizing it.
    authorizedBy:
      value !== true && config.authorizedBy === DEFAULT_AUTHORIZED_BY ? null : config.authorizedBy,
  }),
  summary: () =>
    "Allow cca to swap your Claude Code account by itself, without you present, when an account is close to its limit.",
};

const SMART_SWAP_SPECS: readonly SettingSpec[] = SMART_SWAP_PARAMETERS.map((parameter) => ({
  key: parameter.key,
  group: "smart-swap",
  // A parameter with a step (the week windows) is a whole number of hours.
  kind: parameter.step === undefined ? ("number" as const) : ("integer" as const),
  description: parameter.description,
  min: parameter.min,
  ...(parameter.max === null ? {} : { max: parameter.max }),
  ...(parameter.step === undefined ? {} : { step: parameter.step, max: parameter.max }),
  ...(parameter.validate === undefined ? {} : { check: parameter.validate }),
  confirmWhen: null,
  ...field(parameter.key),
}));

/** "Use the week that is about to expire": a switch kept in `auto-modes.json`; it gives `cca` no power, so no confirmation. */
const WEEK_EXPIRY_ENABLED: SettingSpec = {
  key: "weekExpiryEnabled",
  group: "auto-swap",
  kind: "boolean",
  description:
    "Use the week that is about to expire: spend an account whose week resets soon and harvest the leftover of another one. Off, there is no burn and no harvest.",
  confirmWhen: null,
  store: "auto-modes",
  read: (_config, modes) => modes.weekExpiryEnabled,
  write: (config) => config,
  writeModes: (modes, value) => ({ ...modes, weekExpiryEnabled: value === true }),
};

const positive = (value: number): string | null => (value > 0 ? null : "must be greater than 0");

/** A setting kept in `auto-modes.json`: none of them gives `cca` more power, so none needs a confirmation. */
const modesSetting = (
  key: string,
  group: string,
  kind: SettingKind,
  description: string,
  read: (modes: AutoModes) => SettingValue,
  writeModes: (modes: AutoModes, value: SettingValue) => AutoModes,
  extra: Partial<SettingSpec> = {},
): SettingSpec => ({
  key,
  group,
  kind,
  description,
  confirmWhen: null,
  store: "auto-modes",
  read: (_config, modes) => read(modes),
  write: (config) => config,
  writeModes,
  ...extra,
});

/** The mode selector, the notify-only switch, the respect-manual-swap time and the balance parameters. */
const MODES_SPECS: readonly SettingSpec[] = [
  modesSetting(
    "autoMode",
    "auto-swap",
    "enum",
    "How the automatic swap decides: default (the usual rule) or balance (keep the accounts at a similar load). CCA_AUTO_MODE=balance in the environment overrides it for that process.",
    (modes) => modes.mode,
    (modes, value) => ({ ...modes, mode: value as AutoModes["mode"] }),
    { values: [...AUTO_MODES] },
  ),
  modesSetting(
    "notifyOnly",
    "auto-swap",
    "boolean",
    "Decide as always, but send a notice of what would be swapped instead of swapping.",
    (modes) => modes.notifyOnly,
    (modes, value) => ({ ...modes, notifyOnly: value === true }),
  ),
  modesSetting(
    "respectManualMinutes",
    "auto-swap",
    "integer",
    "After a swap you made, do not undo it by itself for this many minutes, unless the account blocks (0 = off).",
    (modes) => modes.respectManualMinutes,
    (modes, value) => ({ ...modes, respectManualMinutes: Number(value) }),
    { min: 0 },
  ),
  modesSetting(
    "balance.spreadPoints",
    "auto-swap",
    "number",
    "Balance mode: the pressure difference, in points (greater than 0), between the active and the lightest account that moves the slot.",
    (modes) => modes.balance.spreadPoints,
    (modes, value) => ({ ...modes, balance: { ...modes.balance, spreadPoints: Number(value) } }),
    { check: positive },
  ),
  modesSetting(
    "balance.floorPercent",
    "auto-swap",
    "number",
    "Balance mode: below this pressure, in percent, the active account is never balanced away.",
    (modes) => modes.balance.floorPercent,
    (modes, value) => ({ ...modes, balance: { ...modes.balance, floorPercent: Number(value) } }),
    { min: 0, max: MAX_PERCENT },
  ),
  modesSetting(
    "balance.weekWeight",
    "auto-swap",
    "number",
    "Balance mode: how many times the weekly use counts in the pressure of an account (greater than 0).",
    (modes) => modes.balance.weekWeight,
    (modes, value) => ({ ...modes, balance: { ...modes.balance, weekWeight: Number(value) } }),
    { check: positive },
  ),
];

const nested = (
  key: string,
  group: string,
  kind: SettingKind,
  description: string,
  read: SettingSpec["read"],
  write: SettingSpec["write"],
  extra: Partial<SettingSpec> = {},
): SettingSpec => ({ key, group, kind, description, confirmWhen: null, read, write, ...extra });

const notifyKindSpec = (kind: NotifyKind, description: string): SettingSpec =>
  nested(
    `notify.kinds.${kind}`,
    "notifications",
    "boolean",
    description,
    (config) => resolveNotifySettings(config.notify).kinds[kind],
    (config, value) => ({
      ...config,
      notify: {
        ...(config.notify ?? {}),
        kinds: { ...(config.notify?.kinds ?? {}), [kind]: value === true },
      },
    }),
  );

/**
 * A program that receives every notice. It runs by itself, so setting one needs the owner's button; clearing it does
 * not. In a terminal it is refused (as `autoSwap` is): the file is edited by hand, where the person is plainly present.
 */
const NOTIFY_COMMAND: SettingSpec = {
  key: "notify.command",
  group: "notifications",
  kind: "command",
  description:
    "A program of yours that receives every notice (the text arrives on its standard input), instead of WhatsApp and the system notification. Used only while the notification channel is automatic. Clear it to go back to them.",
  confirmWhen: "unless-cleared",
  confirmAction: ConfirmAction.NotifyCommand,
  terminalHint: "To use it from a terminal, edit the notify block of auto.json yourself.",
  read: (config) => resolveNotifySettings(config.notify).command,
  write: (config, value) => {
    const { command: _previous, ...rest } = config.notify ?? {};
    return {
      ...config,
      notify: value === null ? rest : { ...rest, command: [...(value as readonly string[])] },
    };
  },
  summary: (value, config) =>
    notifyCommandSummary(value as readonly string[], resolveNotifySettings(config.notify).channel),
  verify: async (value, searchDirs) =>
    value === null ? null : notifyProgramProblem((value as readonly string[])[0] ?? "", searchDirs),
};

/** Every setting an app may read and change. */
export const SETTINGS: readonly SettingSpec[] = [
  AUTO_SWAP,
  scalar(
    "thresholdPercent",
    "auto-swap",
    "number",
    "Leave the active account when its worst window reaches this percent.",
    {
      min: 1,
      max: MAX_PERCENT,
    },
  ),
  scalar(
    "minMinutesBetweenSwaps",
    "auto-swap",
    "number",
    "Least minutes between two automatic swaps (not for a blocked account).",
    {
      min: 0,
    },
  ),
  scalar("preferClass", "auto-swap", "enum", "The account class to prefer when several fit.", {
    values: ["work", "personal"],
  }),
  scalar(
    "returnMarginPercent",
    "auto-swap",
    "number",
    "How far below the threshold an account must be to be returned to.",
    {
      min: 0,
      max: MAX_PERCENT,
    },
  ),
  scalar(
    "moveToFirstReturn",
    "auto-swap",
    "boolean",
    "When every account is spent, move to the one that returns first.",
  ),
  scalar(
    "burnExpiring",
    "auto-swap",
    "boolean",
    "Use up the account whose week is about to reset, ignoring the threshold.",
  ),
  WEEK_EXPIRY_ENABLED,
  ...MODES_SPECS,
  scalar(
    "minRunwayMinutes",
    "smart-swap",
    "integer",
    "A destination that would run out sooner than this many minutes under the current load is passed over.",
    { min: 0 },
  ),
  scalar(
    "unmeasuredSwapRounds",
    "auto-swap",
    "integer",
    "Runs in a row without measuring the active account before it leaves for a measured one.",
    {
      min: 1,
    },
  ),
  ...SMART_SWAP_SPECS,
  nested(
    "wake.mode",
    "wake",
    "enum",
    "What to do with sessions a limit stopped, after a swap: nothing, notify, or resume them.",
    (config) => config.wake.mode,
    (config, value) => ({ ...config, wake: { ...config.wake, mode: value as AutoConfig["wake"]["mode"] } }),
    {
      values: [...WAKE_MODES],
      confirmWhen: ["resume"],
      summary: () => "Allow cca to resume, by itself, the Claude Code sessions that a usage limit stopped.",
    },
  ),
  nested(
    "wake.prompt",
    "wake",
    "text",
    "The message sent to a resumed session.",
    (config) => config.wake.prompt,
    (config, value) => ({ ...config, wake: { ...config.wake, prompt: String(value) } }),
    {
      confirmWhen: "always",
      // The whole text: what the owner agrees to is what gets written.
      summary: (value) => `Change the message cca types into a resumed session to: "${String(value)}"`,
    },
  ),
  nested(
    "wake.maxSessions",
    "wake",
    "integer",
    "Sessions handled by one wake run.",
    (config) => config.wake.maxSessions,
    (config, value) => ({ ...config, wake: { ...config.wake, maxSessions: Number(value) } }),
    { min: 1, max: MAX_WAKE_SESSIONS },
  ),
  NOTIFY_COMMAND,
  nested(
    "notify.channel",
    "notifications",
    "enum",
    "Which channel notifications prefer: auto, whatsapp, os or none.",
    (config) => resolveNotifySettings(config.notify).channel,
    (config, value) => ({
      ...config,
      notify: { ...(config.notify ?? {}), channel: value as (typeof NOTIFY_CHANNEL_PREFERENCES)[number] },
    }),
    { values: [...NOTIFY_CHANNEL_PREFERENCES] },
  ),
  notifyKindSpec(NotifyKind.Swap, "Tell me about a swap that happened."),
  notifyKindSpec(NotifyKind.Refusal, "Tell me about a swap that did not happen."),
  notifyKindSpec(NotifyKind.GuardPause, "Tell me when the guard pauses or resumes auto-swap."),
  notifyKindSpec(NotifyKind.Alarm, "Tell me about an alarm (measuring keeps failing, a monitor stopped)."),
  nested(
    "notify.dialogTimeoutSeconds",
    "notifications",
    "integer",
    "How long a desktop dialog waits for an answer, in seconds.",
    (config) => resolveNotifySettings(config.notify).dialogTimeoutSeconds,
    (config, value) => ({
      ...config,
      notify: { ...(config.notify ?? {}), dialogTimeoutSeconds: Number(value) },
    }),
    { min: MIN_DIALOG_TIMEOUT_SECONDS, max: MAX_DIALOG_TIMEOUT_SECONDS },
  ),
];

const SPEC_BY_KEY = new Map(SETTINGS.map((spec) => [spec.key, spec]));

function specOf(key: string): SettingSpec {
  const spec = SPEC_BY_KEY.get(key);
  if (spec === undefined) {
    throw new AppError(ErrorCode.UnknownSetting, `Unknown setting "${key}". See cca settings schema --json.`);
  }
  return spec;
}

/** Turns the text of the command line into the value of the setting, or says why it cannot. */
export function parseSettingValue(spec: SettingSpec, raw: string): SettingValue {
  const invalid = (reason: string): AppError =>
    new AppError(ErrorCode.InvalidValue, `${spec.key}: ${reason}`);
  switch (spec.kind) {
    case "boolean":
      if (raw === "true") return true;
      if (raw === "false") return false;
      throw invalid("must be true or false");
    case "number":
    case "integer": {
      const value = Number(raw);
      if (raw.trim() === "" || !Number.isFinite(value)) throw invalid("must be a number");
      const refusal = spec.check?.(value) ?? null;
      if (refusal !== null) throw invalid(refusal);
      if (spec.kind === "integer" && !Number.isInteger(value)) throw invalid("must be a whole number");
      if (spec.min !== undefined && value < spec.min) throw invalid(`must be at least ${spec.min}`);
      if (spec.max !== undefined && spec.max !== null && value > spec.max)
        throw invalid(`must be at most ${spec.max}`);
      return value;
    }
    case "enum":
      if (!(spec.values ?? []).includes(raw))
        throw invalid(`must be one of ${(spec.values ?? []).join(", ")}`);
      return raw;
    case "command": {
      const parsed = parseNotifyCommand(raw);
      if ("reason" in parsed) throw invalid(parsed.reason);
      return parsed.argv;
    }
    case "text":
      if (raw.length < 1 || raw.length > MAX_TEXT_LENGTH || plainText(raw, MAX_TEXT_LENGTH + 1) !== raw) {
        throw invalid(`must be 1 to ${MAX_TEXT_LENGTH} printable characters`);
      }
      return raw;
  }
}

/** A value as the plain-text output prints it: a program's arguments may carry a secret, so only the count shows. */
export function shownValue(value: SettingValue): string {
  if (value === null) return "none";
  return Array.isArray(value) ? `a program with ${value.length} items` : String(value);
}

/** Whether two values are the same setting: a list of texts is compared item by item. */
export function sameValue(left: SettingValue, right: SettingValue): boolean {
  return left === right || JSON.stringify(left) === JSON.stringify(right);
}

export function needsConfirmation(spec: SettingSpec, value: SettingValue): boolean {
  if (spec.confirmWhen === null) return false;
  if (spec.confirmWhen === "unless-cleared") return value !== null;
  return spec.confirmWhen === "always" || spec.confirmWhen.includes(value);
}

export interface SettingEntry {
  readonly key: string;
  readonly group: string;
  readonly kind: SettingKind;
  readonly value: SettingValue;
  readonly default: SettingValue;
  readonly isDefault: boolean;
  /** `burnExpiring` and `autoMode` only, when the environment forces another value for this process. */
  readonly effective?: SettingValue;
}

export interface SettingsPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly settings: readonly SettingEntry[];
  readonly [key: string]: unknown;
}

/** The value the environment forces for this process on a setting, or null. */
function forcedValueOf(key: string, env: Readonly<Record<string, string | undefined>>): SettingValue | null {
  if (key === "burnExpiring") return burnExpiringFromEnv(env);
  if (key === "autoMode") return forcedAutoMode(env);
  return null;
}

function entryOf(
  spec: SettingSpec,
  config: AutoConfig,
  modes: AutoModes,
  env: Readonly<Record<string, string | undefined>>,
): SettingEntry {
  const value = spec.read(config, modes);
  const base = spec.read(defaultAutoConfig(), defaultAutoModes());
  const forced = forcedValueOf(spec.key, env);
  return {
    key: spec.key,
    group: spec.group,
    kind: spec.kind,
    value,
    default: base,
    isDefault: sameValue(value, base),
    ...(forced !== null && forced !== value ? { effective: forced } : {}),
  };
}

/** `cca settings get [key] --json`: the values, with the default of each. Read-only. */
export async function readSettings(
  paths: CcaPaths,
  env: Readonly<Record<string, string | undefined>>,
  key?: string,
): Promise<SettingsPayload> {
  const config = effectiveAutoConfig(await new AutoConfigStore(paths.autoConfigFile).load());
  const { modes } = await readAutoModes(paths);
  const specs = key === undefined ? SETTINGS : [specOf(key)];
  return { version: OUTPUT_VERSION, settings: specs.map((spec) => entryOf(spec, config, modes, env)) };
}

/** `cca settings schema --json`: every key with its type, limits, default and whether it needs the owner's confirmation. */
export function settingsSchema(): {
  version: typeof OUTPUT_VERSION;
  settings: readonly Record<string, unknown>[];
  [key: string]: unknown;
} {
  const defaults = defaultAutoConfig();
  const defaultModes = defaultAutoModes();
  return {
    version: OUTPUT_VERSION,
    settings: SETTINGS.map((spec) => ({
      key: spec.key,
      group: spec.group,
      kind: spec.kind,
      description: spec.description,
      default: spec.read(defaults, defaultModes),
      ...(spec.min === undefined ? {} : { min: spec.min }),
      ...(spec.max === undefined ? {} : { max: spec.max }),
      ...(spec.step === undefined ? {} : { step: spec.step }),
      ...(spec.values === undefined ? {} : { values: spec.values }),
      confirmation:
        spec.confirmWhen === null
          ? "none"
          : spec.confirmWhen === "always"
            ? "required"
            : spec.confirmWhen === "unless-cleared"
              ? { requiredUnless: [null] }
              : { requiredFor: spec.confirmWhen },
    })),
  };
}

/** What the audit line says about a value: the value itself, except for free text, which is only measured. */
function auditedValue(spec: SettingSpec, value: SettingValue): string {
  // A program's arguments may carry a secret: only how many items there are is written.
  if (spec.kind === "command") {
    return value === null
      ? `${spec.key} cleared`
      : `${spec.key} set (${(value as readonly string[]).length} items)`;
  }
  if (spec.kind !== "text") return `${spec.key}=${String(value)}`;
  const text = String(value);
  return `${spec.key} changed (length ${text.length}, sha256 ${createHash("sha256").update(text).digest("hex").slice(0, 12)})`;
}

/**
 * What the owner is asked to allow when auto-swap is turned on, written from the configuration that will be saved:
 * the limit, what happens to an account about to reset, and what happens to sessions a limit stopped (with the text
 * that would be typed into them, in full).
 */
export function autoSwapSummary(config: AutoConfig, weekExpiryOn = true): string {
  const parts = [
    `Allow cca to swap your Claude Code account by itself, without you present, when the active account reaches ${config.thresholdPercent}% of its worst usage window.`,
  ];
  // With the switch "use the week that is about to expire" off there is no burn, so none is promised.
  if (config.burnExpiring && weekExpiryActive({ ...config, weekExpiryEnabled: weekExpiryOn })) {
    parts.push("It will also use up an account whose week is about to reset, ignoring that limit.");
  }
  if (config.wake.mode === "notify") {
    parts.push("After a swap it will tell you about the sessions a limit stopped.");
  } else if (config.wake.mode === "resume") {
    parts.push(
      `After a swap it will resume, by itself, up to ${config.wake.maxSessions} sessions a limit stopped, typing into each: "${config.wake.prompt}"`,
    );
  }
  return parts.join(" ");
}

export interface SetSettingPayload {
  readonly version: typeof OUTPUT_VERSION;
  readonly key: string;
  readonly value: SettingValue;
  readonly previous: SettingValue;
  readonly changed: boolean;
  readonly [key: string]: unknown;
}

export interface SetSettingDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** The folders of the PATH, to find a program given by bare name (`notify.command`). Default: none. */
  readonly searchDirs?: readonly string[];
}

/**
 * `cca settings set <key> <value>`. The value is checked before anything is written, so a value that is not allowed
 * leaves `auto.json` exactly as it was. A setting that gives `cca` more power (swap by itself, resume sessions, change
 * what is typed into them) needs the owner's confirmation in the app, so it is refused without `--events jsonl`.
 */
export async function setSetting(
  deps: SetSettingDeps,
  app: AppSession,
  key: string,
  raw: string,
): Promise<SetSettingPayload> {
  const spec = specOf(key);
  const value = parseSettingValue(spec, raw);
  const store = new AutoConfigStore(deps.paths.autoConfigFile);
  const seen = await store.fingerprint();
  const current = effectiveAutoConfig(await store.load());
  const previous = spec.read(current, (await readAutoModes(deps.paths)).modes);
  const grantsAutoSwap = spec.key === "autoSwap" && value === true;
  /** The configuration after this change, from `config`; refuses a value the schema does not accept. */
  const apply = (config: AutoConfig): AutoConfig => {
    let next = spec.write(config, value);
    if (grantsAutoSwap) {
      next = {
        ...next,
        authorizedBy: "the owner, confirmed in the app",
        authorizedAt: deps.clock.now().toISOString(),
      };
    }
    const checked = autoConfigSchema.safeParse(next);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      throw new AppError(ErrorCode.InvalidValue, `${key}: ${issue?.message ?? "the value is not allowed"}`);
    }
    return checked.data;
  };
  const proposed = apply(current); // refuses a bad value before the owner is asked anything
  const unusable = (await spec.verify?.(value, deps.searchDirs ?? [])) ?? null;
  if (unusable !== null) throw new AppError(ErrorCode.InvalidValue, `${key}: ${unusable}`);
  if (needsConfirmation(spec, value) && spec.summary !== undefined && !grantsAutoSwap) {
    // What the owner is shown must be all of what is written: a summary that would be cut off is refused.
    if (!summaryFitsInWindow(spec.summary(value, proposed))) {
      throw new AppError(
        ErrorCode.InvalidValue,
        `${key}: too long to show you in full before it is saved; use fewer or shorter items`,
      );
    }
  }
  let confirmation: ConfirmationRecord | undefined;
  if (needsConfirmation(spec, value)) {
    if (!app.appMode) {
      throw new AppError(
        ErrorCode.NotConfirmed,
        `${key} gives cca more power on its own; it needs --events jsonl so you confirm it in the app. ${spec.terminalHint ?? "In a terminal use cca auto enable."}`,
        { reason: "confirmation-required" },
      );
    }
    const action: ConfirmActionName = grantsAutoSwap
      ? ConfirmAction.EnableAutoSwap
      : (spec.confirmAction ?? ConfirmAction.GrantPower);
    confirmation = await app.confirm({
      action,
      summary: grantsAutoSwap
        ? autoSwapSummary(proposed, (await readAutoModes(deps.paths)).modes.weekExpiryEnabled)
        : (spec.summary?.(value, proposed) ?? `Change ${key}.`),
    });
  }
  if (!sameValue(previous, value) || grantsAutoSwap) {
    if (spec.store === "auto-modes" && spec.writeModes !== undefined) {
      const write = spec.writeModes;
      // `auto-modes.json` is written under its own lock, from what is in it now.
      await updateAutoModes(deps.paths, (latest) => write(latest, value));
    } else {
      // Written under the lock from what is in the file NOW. After a confirmation, only if the file is still the one
      // the owner was told about: a change made meanwhile (an `auto disable`, say) is never undone with an old copy.
      await store.modify(
        (latest) => apply(latest ?? defaultAutoConfig()),
        confirmation === undefined ? undefined : seen,
      );
    }
    if (app.appMode) {
      await recordAppAction(deps.paths, deps.clock, {
        action: "settings-set",
        reason: auditedValue(spec, value),
        message: `Setting ${auditedValue(spec, value)}`,
        ...(confirmation === undefined ? {} : { confirmation }),
      });
    }
  }
  return { version: OUTPUT_VERSION, key, value, previous, changed: !sameValue(previous, value) };
}

export { DEFAULT_BURN_EXPIRING, DEFAULT_DIALOG_TIMEOUT_SECONDS, withEnvOverrides };
