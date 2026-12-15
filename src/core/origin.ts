/**
 * Who triggered a decision or a swap. Written to events, auto.log lines and swap journals so that, afterwards, it is
 * possible to prove whether a swap came from the schedule, the limit hook, a hand-run `cca auto`, a manual
 * `cca swap`, or from outside cca altogether.
 */
export const Origin = {
  /** The launchd schedule (`cca auto ... --scheduled`). */
  Scheduled: "scheduled",
  /** The Claude Code StopFailure hook (`cca auto ... --limit-hit`). */
  LimitHook: "limit-hook",
  /** `cca auto` run by hand (with or without `--unattended`). */
  ManualAuto: "manual-auto",
  /** `cca swap`, `cca swap --undo` and `cca swap --restore`. */
  ManualSwap: "manual-swap",
  /** `cca limit-hit`: an external client (for example an assistant that runs `claude -p`) asked for a swap after a limit error. */
  Client: "client",
  /** An agent asked through the cca MCP server (`cca mcp`). */
  Agent: "agent",
  /**
   * A graphical app drove `cca` in the app mode (`--events jsonl`) and the owner confirmed in the app's window.
   * Never set by a hook, a scheduled run or the MCP server (docs/APP-PROTOCOL.md, "Confirmation").
   */
  App: "app",
  /** A switch detected in the slot that cca did not perform (for example a `/login` or the VS Code extension). */
  External: "external",
} as const;
export type OriginName = (typeof Origin)[keyof typeof Origin];

export const ORIGIN_VALUES = [
  Origin.Scheduled,
  Origin.LimitHook,
  Origin.ManualAuto,
  Origin.ManualSwap,
  Origin.Client,
  Origin.Agent,
  Origin.App,
  Origin.External,
] as const;

/** Origins that are the owner's own choice of account (the terminal and the app's window): what `respectManualMinutes` protects. */
export const MANUAL_ORIGINS: ReadonlySet<string> = new Set([Origin.ManualSwap, Origin.App]);

/**
 * Origin of an unattended run from its flags (`client` wins, then `--limit-hit` over `--scheduled`, as for the
 * run-lock holder).
 */
export function originOfRun(flags: {
  readonly client?: boolean;
  readonly limitHit?: boolean;
  readonly scheduled?: boolean;
}): OriginName {
  if (flags.client === true) return Origin.Client;
  if (flags.limitHit === true) return Origin.LimitHook;
  if (flags.scheduled === true) return Origin.Scheduled;
  return Origin.ManualAuto;
}
