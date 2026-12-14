import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { failCommand } from "../app/errors.js";
import { reportScheduleJson } from "../app/schedule-output.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { fileExistsAt } from "../auto/schedule.js";
import { type CcaEnv, resolvePaths } from "../core/paths.js";
import { Platform, type PlatformName, platformOf } from "../core/platform.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { DEFAULT_TIME_ZONE, formatInstant } from "../meter/time.js";
import { UserFacingError } from "../registry/user-error.js";
import { parsePort } from "../router/router-config.js";
import { RouterStateFile } from "../router/router-events.js";
import { fetchRouterHealth, type RouterProbe } from "../router/router-probe.js";
import { RouterService } from "../router/router-service.js";
import { RouterSettings } from "../router/router-settings.js";
import { createRouterServer, type RouterServerOverrides, resolveUpstreamUrl } from "../router/serve.js";
import { stableNodePath } from "./auto-commands.js";
import { scheduledEnv } from "./scheduled-env.js";

const JSON_INDENT = 2;

export interface RouterCliDeps {
  readonly env?: CcaEnv;
  readonly io?: { out(text: string): void; err(text: string): void };
  readonly setExitCode?: (code: number) => void;
  readonly clock?: ClockPort;
  /** External programs (`launchctl` or `systemctl`, `ps`, `lsof`). Default: the real ones; tests inject a fake. */
  readonly commands?: CommandRunner;
  readonly probe?: RouterProbe;
  readonly nodePath?: string;
  /** `dist/cli/main.js`, written into the plist. */
  readonly mainScript?: string;
  readonly uid?: number;
  /** Default: the platform this process runs on. */
  readonly platform?: PlatformName;
  readonly fileExists?: (file: string) => Promise<boolean>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly nowMs?: () => number;
  readonly timeZone?: string;
  /** Tests only: replaces what `router serve` builds (a fake Anthropic server). */
  readonly serveOverrides?: Partial<RouterServerOverrides>;
  /** Tests only: when it resolves, `router serve` stops and returns. Default: SIGTERM/SIGINT. */
  readonly stopWhen?: Promise<void>;
}

/** `cca router`: an always-on local router that forwards Claude Code to Anthropic and attributes plan-limit 429s. */
export function registerRouterCommands(program: Command, deps: RouterCliDeps = {}): void {
  const io = deps.io ?? {
    out: (text: string) => process.stdout.write(`${text}\n`),
    err: (text: string) => process.stderr.write(`${text}\n`),
  };
  const setExitCode =
    deps.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  const clock = deps.clock ?? systemClock;
  const env = deps.env ?? (process.env as CcaEnv);
  const commands = deps.commands ?? realCommandRunner;
  const timeZone = deps.timeZone ?? DEFAULT_TIME_ZONE;
  const paths = () => resolvePaths(env);
  const platform = deps.platform ?? platformOf();

  function service(): RouterService {
    const uid = deps.uid ?? process.getuid?.();
    if (uid === undefined && platform === Platform.Macos) {
      throw new UserFacingError("I could not find your uid for launchctl.");
    }
    const extraEnv = scheduledEnv(env);
    return new RouterService({
      paths: paths(),
      commands,
      probe: deps.probe ?? fetchRouterHealth,
      nodePath: deps.nodePath ?? stableNodePath(process.execPath),
      mainScript:
        deps.mainScript ??
        resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli", "main.js"),
      uid: uid ?? 0,
      platform,
      extraEnv,
      fileExists: deps.fileExists ?? fileExistsAt,
      sleep: deps.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))),
      nowMs: deps.nowMs ?? (() => Date.now()),
    });
  }

  const run = async (work: () => Promise<void>, json = false): Promise<void> => {
    try {
      await work();
    } catch (error) {
      failCommand(
        { io, setExitCode },
        json,
        error,
        "Something unexpected happened in the router command.",
        1,
      );
    }
  };

  const router = program
    .command("router")
    .description(
      "Local router for Claude Code: forwards everything to Anthropic untouched and attributes plan-limit 429s to the account that sent the request.",
    );

  router
    .command("status")
    .description("Is it up? Last decision, and whether it is installed in settings.json and scheduled.")
    .option("--json", "stable JSON output")
    .action((options: { json?: boolean }) =>
      run(async () => {
        const svc = service();
        const config = await svc.config.load();
        const health = await (deps.probe ?? fetchRouterHealth).health(config.port);
        const state = await new RouterStateFile(paths().routerStateFile).read();
        const settings = await new RouterSettings(paths()).status();
        const scheduled = await svc.isScheduled();
        if (options.json === true) {
          io.out(
            JSON.stringify(
              {
                version: 1,
                up: health.up,
                port: config.port,
                startedAt: health.up ? (state?.startedAt ?? null) : null,
                lastDecision: state?.lastDecision ?? null,
                scheduled,
                installedInSettings: settings.installed,
                settingsPointsToRouter: settings.baseUrlInPlace,
              },
              null,
              JSON_INDENT,
            ),
          );
          setExitCode(health.up ? 0 : 1);
          return;
        }
        io.out(
          health.up
            ? `Router: UP on port ${config.port}.`
            : `Router: DOWN (port ${config.port}). Start it with \`cca router start\`.`,
        );
        io.out(
          state?.lastDecision == null
            ? "Last decision: none recorded yet."
            : `Last decision: ${formatInstant(state.lastDecision.at, timeZone)}, route ${state.lastDecision.route}, reason ${state.lastDecision.reason} (${state.lastDecision.path}).`,
        );
        io.out(
          settings.installed
            ? `Installed in settings.json: yes${settings.baseUrlInPlace ? "" : " (but the ANTHROPIC_BASE_URL there now points somewhere else)"}.`
            : "Installed in settings.json: no (new sessions still talk to Anthropic directly). Install with `cca router install`.",
        );
        io.out(
          scheduled
            ? `${platform === Platform.Linux ? "systemd" : "launchd"} schedule: installed.`
            : `${platform === Platform.Linux ? "systemd" : "launchd"} schedule: not installed.`,
        );
        io.out(
          "Claude Code sessions opened before the install must be reopened once to start pointing at the router.",
        );
        setExitCode(health.up ? 0 : 1);
      }, options.json === true),
    );

  router
    .command("install")
    .description(
      "Installs the router as a background service (launchd on macOS, a systemd user service on Linux and WSL2), waits for it to answer and only then points new sessions at it (settings.json).",
    )
    .option("--port <port>", "local port of the router (default 20992)")
    .option("--json", "stable JSON output; a failure is an error envelope")
    .action((options: { port?: string; json?: boolean }) =>
      run(async () => {
        const json = options.json === true;
        const lines: string[] = [];
        const say = (line: string): void => {
          if (json) lines.push(line);
          else io.out(line);
        };
        const svc = service();
        const settings = new RouterSettings(paths());
        if (options.port !== undefined) await svc.config.update({ port: parsePort(options.port) });
        for (const line of await svc.install()) say(line);
        await svc.waitUntilUp();
        say("Router is up.");
        const { port } = await svc.config.load();
        for (const line of (await settings.install(port, clock.now())).lines) say(line);
        if (json) reportScheduleJson({ io, setExitCode }, true, lines);
      }, options.json === true),
    );

  router
    .command("uninstall")
    .description("Restores settings.json and removes the router service (the emergency exit).")
    .option("--json", "stable JSON output; a failure is an error envelope")
    .action((options: { json?: boolean }) =>
      run(async () => {
        const json = options.json === true;
        const lines: string[] = [];
        const say = (line: string): void => {
          if (json) lines.push(line);
          else io.out(line);
        };
        const svc = service();
        for (const line of (await new RouterSettings(paths()).uninstall()).lines) say(line);
        for (const line of await svc.uninstall()) say(line);
        say(
          "Warning: Claude Code sessions that were already open with the router stop connecting now; reopen each one once.",
        );
        if (json) reportScheduleJson({ io, setExitCode }, true, lines);
      }, options.json === true),
    );

  router
    .command("start")
    .description(
      "Starts the router through its service manager (schedules it the first time) and waits for it to answer.",
    )
    .action(() =>
      run(async () => {
        const svc = service();
        for (const line of await svc.start()) io.out(line);
        await svc.waitUntilUp();
        io.out("Router is up.");
      }),
    );

  router
    .command("stop")
    .description("Stops the router (the schedule stays and it comes back with the next login session).")
    .action(() =>
      run(async () => {
        for (const line of await service().stop()) io.out(line);
      }),
    );

  router
    .command("serve")
    .description(
      "Runs the router in the foreground (this is what the service manager executes; you do not need to call it).",
    )
    .action(() =>
      run(async () => {
        const config = await service().config.load();
        const server = createRouterServer(paths(), {
          port: config.port,
          clock,
          commands,
          anthropicBaseUrl: resolveUpstreamUrl(env),
          interceptor: config.interceptor,
          mainScript:
            deps.mainScript ??
            resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli", "main.js"),
          nodePath: deps.nodePath ?? stableNodePath(process.execPath),
          env,
          platform,
          ...(deps.serveOverrides ?? {}),
        });
        let port: number;
        try {
          port = await server.start();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
            throw new UserFacingError(
              `Port ${config.port} is already in use by another program. Choose another: cca router install --port <port>.`,
            );
          }
          throw error;
        }
        io.out(`[${clock.now().toISOString()}] router up on 127.0.0.1:${port}`);
        // When the router is down every session stops: a stray error in a background task is logged, not fatal.
        const survive = (error: unknown): void =>
          io.err(`[${clock.now().toISOString()}] ignored: ${error instanceof Error ? error.name : "error"}`);
        if (deps.stopWhen === undefined) {
          process.on("uncaughtException", survive);
          process.on("unhandledRejection", survive);
        }
        await (deps.stopWhen ??
          new Promise<void>((resolveStop) => {
            for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => resolveStop());
          }));
        await server.stop();
      }),
    );
}
