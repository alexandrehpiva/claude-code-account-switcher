/** Default port of the local router. */
export const ROUTER_DEFAULT_PORT = 20_992;
/** The router listens on this address only. */
export const ROUTER_HOST = "127.0.0.1";
export const ROUTER_LAUNCH_AGENT_LABEL = "com.claude-accounts.router";
export const ROUTER_SERVICE_NAME = "cca-router";
/** The router's own health path (Anthropic does not use it; it is never forwarded). */
export const ROUTER_HEALTH_PATH = "/_cca/health";
export const ROUTER_PROBE_TIMEOUT_MS = 2_000;

/** FIXED Anthropic destination: the router is never an open proxy (nothing in a request chooses the destination). */
export const ANTHROPIC_UPSTREAM_URL = "https://api.anthropic.com";

/**
 * The only requests whose response is inspected for a plan limit (POST, JSON body of the Messages API). Everything
 * else is a plain passthrough.
 */
export const WATCHED_PATHS: readonly string[] = ["/v1/messages", "/v1/messages/count_tokens"];

/** Variables of the `env` block of settings.json that `cca router install` writes. */
export const RouterEnv = {
  BaseUrl: "ANTHROPIC_BASE_URL",
  /** Makes Claude Code treat the router address as Anthropic itself (see docs/lab/router). */
  AssumeFirstParty: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
} as const;

/** Route of each request in the log (one per decision). The router has a single destination. */
export const RouterRoute = { Anthropic: "anthropic" } as const;
export type RouterRoute = (typeof RouterRoute)[keyof typeof RouterRoute];

/** Short, stable reason (in English) of each decision. */
export const RouterReason = {
  /** The common path: forwarded to Anthropic, answer returned untouched. */
  Default: "default",
  /** Plan limit, and no Claude account has headroom: the 429 was passed through intact (nothing else to do). */
  PlanLimitNoSlackPassthrough: "plan-limit-no-slack-passthrough",
  /** Plan limit, but another account has headroom: the 429 was passed through (auto-swap takes care of it). */
  PlanLimitSlackAvailable: "plan-limit-slack-available",
  /** Plan limit, but the cca state cannot decide (no active account in the vault, or unreadable): passed through. */
  PlanLimitUndecidable: "plan-limit-undecidable",
  /** Anthropic did not answer (network down or connection refused): a clear error was returned to the client. */
  UpstreamError: "upstream-error",
  /** A 429 that is not a plan limit (burst or another window): passed through intact. */
  RateLimitNotPlan: "rate-limit-not-plan",
  /** A plan limit came back, the slot was swapped and the request was repeated with the new credential. */
  PlanLimitRetried: "plan-limit-retried-after-swap",
  /** A plan limit came back and no swap happened in time (or none was possible): the 429 was handed back untouched. */
  PlanLimitGaveUp: "plan-limit-gave-up",
  /** An event of the gate (held, swap started/done/failed, released, timeout...). The kind is in `detail`. */
  Interceptor: "interceptor",
} as const;
export type RouterReason = (typeof RouterReason)[keyof typeof RouterReason];
