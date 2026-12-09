import type { CommandRunner } from "../auto/command-runner.js";
import { realCommandRunner } from "../auto/command-runner.js";
import type { CcaEnv, CcaPaths } from "../core/paths.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { UserFacingError } from "../registry/user-error.js";
import { ClaudeCapacityJudge } from "./claude-capacity.js";
import { ANTHROPIC_UPSTREAM_URL } from "./constants.js";
import { RouterLog, RouterStateFile } from "./router-events.js";
import { RouterServer } from "./router-server.js";

const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "localhost", "[::1]", "::1"];

/**
 * Upstream the router forwards to. Always Anthropic, except when `CCA_ROUTER_UPSTREAM_URL` is set: a hook for tests
 * and lab runs that point the router at a local fake server. It only accepts a plain `http` address on a loopback host
 * (a value anywhere else is refused, so it cannot send credentials off the machine), and the launchd agent never
 * receives it.
 */
export function resolveUpstreamUrl(env: CcaEnv): string {
  const override = env.CCA_ROUTER_UPSTREAM_URL;
  if (override === undefined || override === "") return ANTHROPIC_UPSTREAM_URL;
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    throw new UserFacingError("CCA_ROUTER_UPSTREAM_URL is not a valid URL.");
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTNAMES.includes(url.hostname)) {
    throw new UserFacingError(
      "CCA_ROUTER_UPSTREAM_URL must be an http address on a loopback host (tests only).",
    );
  }
  return override;
}

export interface RouterServerOverrides {
  readonly port: number;
  readonly clock?: ClockPort;
  readonly commands?: CommandRunner;
  /** Tests and lab only: a fake Anthropic server. In production it is always the constant. */
  readonly anthropicBaseUrl?: string;
}

/** Builds the real router: cca state on disk, log and state in files. */
export function createRouterServer(paths: CcaPaths, overrides: RouterServerOverrides): RouterServer {
  const clock = overrides.clock ?? systemClock;
  const commands = overrides.commands ?? realCommandRunner;
  return new RouterServer({
    port: overrides.port,
    clock,
    anthropicBaseUrl: overrides.anthropicBaseUrl ?? ANTHROPIC_UPSTREAM_URL,
    capacity: new ClaudeCapacityJudge({ paths, clock, commands }),
    log: new RouterLog(paths.routerLogFile),
    state: new RouterStateFile(paths.routerStateFile),
  });
}
