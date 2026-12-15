/**
 * What `cca` offers to a graphical app that drives it as a process (see docs/APP-PROTOCOL.md).
 *
 * `PROTOCOL_VERSION` changes only when something an app relies on changes name, type or meaning. New commands,
 * events and fields are added without changing it; an app tells them apart with `features`.
 */
export const PROTOCOL_VERSION = 1;
/** Version of every JSON object and event line the app protocol prints (`version` field). */
export const OUTPUT_VERSION = 1;

/** Stable feature identifiers. Each one is only listed when the commands behind it exist (see `FEATURE_COMMANDS`). */
export const AppFeature = {
  UsageTokens: "usage-tokens",
  /** Every failure of a command with `--json` or `--events` is the error envelope on stdout. */
  ErrorJson: "error-json",
  /** `cca swap [--undo] [--dry-run] --json`: one object with outcome, from, to, journalId and messages. */
  SwapJson: "swap-json",
  /** The app mode (`--events jsonl`): confirmation by the app's window, bound to a nonce. */
  AppConfirm: "app-confirm",
  /** `cca account add --events jsonl`: two browser sign-ins (stored login and measurement login) with events. */
  AccountEvents: "account-events",
  /** `cca account rename`, `set-class` and `remove`, plus `add --replace`. */
  AccountManage: "account-manage",
  /** `cca settings get|set|schema`, `auto enable|disable --json`, `policy set`. */
  SettingsJson: "settings-json",
  /** `--json` on `auto install-schedule|uninstall-schedule`, `guard install-schedule|uninstall-schedule`, `router install|uninstall`. */
  SchedulerJson: "scheduler-json",
  /** `cca auto decisions`, the new fields of `auto status` and `auto simulate --with`: read-only explanation of the automatic swap. */
  AutoExplain: "auto-explain",
  /** `weekExpiryEnabled` and the 5 h step (`step: 5`) of `harvestWeekHours` and `nearResetWeekHours` in `settings schema`. */
  WeekExpiry: "week-expiry",
  /** The settings `autoMode`, `notifyOnly`, `respectManualMinutes`, `balance.*` and `account set-auto-swap` (docs/APP-PROTOCOL.md, "Modes and variants"). */
  AutoModes: "auto-modes",
  /** `cca priority start|stop|extend|status`: one account kept in the slot for a limited time (docs/APP-PROTOCOL.md, "Priority"). */
  Priority: "priority",
  /** Automatic swap is on when there is no `auto.json`; `auto disable` writes the file; the notice `auto-default-on` (docs/APP-PROTOCOL.md, "Automatic swap on by default"). */
  AutoDefaultOn: "auto-default-on",
  /** `notify.command` in `settings`, and `notify status|test --json` for the app (docs/APP-PROTOCOL.md, "Notifications"). */
  NotifyConfig: "notify-config",
  /** `usage.effectiveSlack` in `status --json`: how much each account can still spend before the automatic swap leaves it (docs/APP-PROTOCOL.md, "Effective headroom in status"). */
  EffectiveSlackStatus: "effective-slack-status",
} as const;
export type AppFeatureName = (typeof AppFeature)[keyof typeof AppFeature];

/** The commands each feature stands on, as command paths; a test proves every one is registered. */
export const FEATURE_COMMANDS: Readonly<Record<AppFeatureName, readonly (readonly string[])[]>> = {
  [AppFeature.UsageTokens]: [["usage", "tokens"]],
  [AppFeature.ErrorJson]: [["status"], ["accounts", "list"], ["policy", "check"]],
  [AppFeature.SwapJson]: [["swap"]],
  [AppFeature.AppConfirm]: [["swap"]],
  [AppFeature.AccountEvents]: [["account", "add"]],
  [AppFeature.AccountManage]: [
    ["account", "rename"],
    ["account", "set-class"],
    ["account", "remove"],
  ],
  [AppFeature.SettingsJson]: [
    ["settings", "get"],
    ["settings", "set"],
    ["settings", "schema"],
    ["auto", "enable"],
    ["auto", "disable"],
    ["policy", "set"],
  ],
  [AppFeature.SchedulerJson]: [
    ["auto", "install-schedule"],
    ["auto", "uninstall-schedule"],
    ["guard", "install-schedule"],
    ["guard", "uninstall-schedule"],
    ["router", "install"],
    ["router", "uninstall"],
  ],
  [AppFeature.AutoExplain]: [
    ["auto", "decisions"],
    ["auto", "status"],
    ["auto", "simulate"],
  ],
  [AppFeature.WeekExpiry]: [
    ["settings", "get"],
    ["settings", "set"],
    ["settings", "schema"],
    ["auto", "config"],
  ],
  [AppFeature.AutoModes]: [
    ["settings", "get"],
    ["settings", "set"],
    ["settings", "schema"],
    ["account", "set-auto-swap"],
    ["auto", "status"],
  ],
  [AppFeature.Priority]: [
    ["priority", "start"],
    ["priority", "stop"],
    ["priority", "extend"],
    ["priority", "status"],
  ],
  [AppFeature.AutoDefaultOn]: [
    ["auto", "disable"],
    ["auto", "status"],
    ["auto", "config"],
    ["settings", "schema"],
  ],
  [AppFeature.NotifyConfig]: [
    ["settings", "get"],
    ["settings", "set"],
    ["settings", "schema"],
    ["notify", "status"],
    ["notify", "test"],
  ],
  [AppFeature.EffectiveSlackStatus]: [["status"]],
};

export function supportedFeatures(): readonly AppFeatureName[] {
  return Object.values(AppFeature);
}
