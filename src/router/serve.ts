import { userInfo } from "node:os";
import { join } from "node:path";
import { AutoConfigStore } from "../auto/auto-config.js";
import { AutoStateStore } from "../auto/auto-state.js";
import type { CommandRunner } from "../auto/command-runner.js";
import { realCommandRunner } from "../auto/command-runner.js";
import { executableFinder } from "../auto/schedule.js";
import { type CcaEnv, type CcaPaths, searchPathOf } from "../core/paths.js";
import { type PlatformName, platformOf } from "../core/platform.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { createKeychain } from "../keychain/factory.js";
import { osChannelFor } from "../notify/os-real.js";
import { UserFacingError } from "../registry/user-error.js";
import { ClaudeCapacityJudge } from "./claude-capacity.js";
import { ANTHROPIC_UPSTREAM_URL, RouterReason, RouterRoute } from "./constants.js";
import { KeychainCredentialBook } from "./credential-book.js";
import { AutoStateHoldBook } from "./hold-book.js";
import { type Alerter, Interceptor, type InterceptorEvent, type SwapTrigger } from "./interceptor.js";
import { MeterFeed } from "./meter-feed.js";
import { WhatsAppAlerter } from "./owner-alert.js";
import type { InterceptorConfig } from "./router-config.js";
import { RouterLog, RouterStateFile } from "./router-events.js";
import { type InterceptorWiring, RouterServer } from "./router-server.js";
import { ProcessSwapTrigger } from "./swap-trigger.js";

const LOOPBACK_HOSTNAMES: readonly string[] = ["127.0.0.1", "localhost", "[::1]", "::1"];

/**
 * Upstream the router forwards to. Always Anthropic, except when `CCA_ROUTER_UPSTREAM_URL` is set: a hook for tests
 * and lab runs that point the router at a local fake server. It only accepts a plain `http` address on a loopback host
 * (a value anywhere else is refused, so it cannot send credentials off the machine), and the scheduled service never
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
  /** The gate (`router.json`). Absent = no gate: the router only forwards and records. */
  readonly interceptor?: InterceptorConfig;
  /** `dist/cli/main.js` of this installation: the swap runs `cca auto` through it. */
  readonly mainScript?: string;
  readonly nodePath?: string;
  readonly env?: CcaEnv;
  /** Default: the platform this process runs on. */
  readonly platform?: PlatformName;
  /** Tests only: replace the swap run, the owner alert, or the pause between releases. */
  readonly swapTrigger?: SwapTrigger;
  readonly alerter?: Alerter;
  readonly sleep?: (ms: number) => Promise<void>;
}

function gateLogger(log: RouterLog, clock: ClockPort): (event: InterceptorEvent) => void {
  return (event) => {
    const parts: string[] = [event.kind];
    if (event.account !== undefined && event.account !== null) parts.push(`account=${event.account}`);
    if (event.journalId !== undefined && event.journalId !== null) parts.push(`journal=${event.journalId}`);
    if (event.waited !== undefined) parts.push(`waited=${event.waited}ms`);
    if (event.detail !== undefined) parts.push(event.detail);
    void log.append({
      at: clock.now().toISOString(),
      route: RouterRoute.Anthropic,
      reason: RouterReason.Interceptor,
      path: "-",
      detail: parts.join(" "),
    });
  };
}

function buildGate(
  paths: CcaPaths,
  clock: ClockPort,
  commands: CommandRunner,
  log: RouterLog,
  overrides: RouterServerOverrides,
  config: InterceptorConfig,
): InterceptorWiring | undefined {
  const env = overrides.env ?? (process.env as CcaEnv);
  const platform = overrides.platform ?? platformOf();
  const capacity = new ClaudeCapacityJudge({
    paths,
    clock,
    commands,
    platform,
    env: variablesOf(env),
  });
  const credentials = new KeychainCredentialBook({
    paths,
    keychain: createKeychain(env, platform).keychain,
    keychainAccount: userInfo().username,
    clock,
  });
  const swap =
    overrides.swapTrigger ??
    (overrides.mainScript === undefined
      ? null
      : new ProcessSwapTrigger({
          nodePath: overrides.nodePath ?? process.execPath,
          mainScript: overrides.mainScript,
          env: process.env,
        }));
  if (swap === null) return undefined;
  const gate = new Interceptor({
    clock,
    config,
    swap,
    holds: new AutoStateHoldBook(new AutoStateStore(paths.autoStateFile), clock),
    alert:
      overrides.alerter ??
      new WhatsAppAlerter({
        config: new AutoConfigStore(paths.autoConfigFile),
        runner: commands,
        resolveExecutable: executableFinder(searchPathOf(env)),
        ...osOptionOf(osChannelFor(undefined, process.env, executableFinder(searchPathOf(env)))),
      }),
    activeAccount: () => capacity.activeAccountId(),
    invalidate: () => credentials.invalidate(),
    log: gateLogger(log, clock),
    ...(overrides.sleep === undefined ? {} : { sleep: overrides.sleep }),
  });
  return { gate, credentials, meterFeed: new MeterFeed(join(paths.home, "meter-input"), clock) };
}

/** Builds the real router: cca state on disk, log and state in files. */
export function createRouterServer(paths: CcaPaths, overrides: RouterServerOverrides): RouterServer {
  const clock = overrides.clock ?? systemClock;
  const commands = overrides.commands ?? realCommandRunner;
  const log = new RouterLog(paths.routerLogFile);
  const gate =
    overrides.interceptor === undefined
      ? undefined
      : buildGate(paths, clock, commands, log, overrides, overrides.interceptor);
  return new RouterServer({
    port: overrides.port,
    clock,
    anthropicBaseUrl: overrides.anthropicBaseUrl ?? ANTHROPIC_UPSTREAM_URL,
    capacity: new ClaudeCapacityJudge({
      paths,
      clock,
      commands,
      platform: overrides.platform ?? platformOf(),
      env: variablesOf(overrides.env ?? (process.env as CcaEnv)),
    }),
    log,
    state: new RouterStateFile(paths.routerStateFile),
    ...(gate === undefined ? {} : { interceptor: gate }),
  });
}

/** `CcaEnv` lists only the path variables; the judge also reads CCA_AUTO_BURN_EXPIRING. */
function variablesOf(env: CcaEnv): Readonly<Record<string, string | undefined>> {
  return env as Readonly<Record<string, string | undefined>>;
}

function osOptionOf<T>(os: T | undefined): { os?: T } {
  return os === undefined ? {} : { os };
}
