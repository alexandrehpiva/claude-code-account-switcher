import { readFileSync } from "node:fs";
import type { Command } from "commander";
import { AutoConfigStore } from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { executableFinder } from "../auto/schedule.js";
import { type CcaEnv, searchPathOf } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { createCcaTools } from "../mcp/cca-tools.js";
import { McpServer, serveStdio } from "../mcp/server.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE } from "../meter/time.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { createNotifier } from "../notify/create-notifier.js";
import type { ExecutableResolver } from "../notify/notifier.js";
import { OsChannel } from "../notify/os-channel.js";
import { osChannelFor } from "../notify/os-real.js";
import { resolveNotifySettings } from "../notify/settings.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

/** Version of the installed package (`dist/cli` and `src/cli` both sit two folders below `package.json`). */
function packageVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const version = (raw as { version?: unknown }).version;
    return typeof version === "string" ? version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export interface McpCliDeps extends SwapCliDeps {
  readonly env?: CcaEnv;
  readonly meterRunner?: ProcessRunner;
  readonly timeZone?: string;
  readonly version?: string;
  readonly commandRunner?: CommandRunner;
  readonly resolveExecutable?: ExecutableResolver;
  /** Tests only: where the server reads requests and writes answers. */
  readonly serve?: (server: McpServer) => Promise<void>;
}

/**
 * `cca mcp`: serves the cca MCP server on stdio for agents (Claude Code, the WhatsApp assistant). It is the agent's
 * way to swap accounts without the typed confirmation: the safety lives in the tools (registered account, working
 * login, real headroom in both windows, backup and identity check, journal, a message to the owner on every swap).
 * The typed confirmation of `cca swap --live` stays as it is for the terminal.
 */
export function registerMcpCommands(program: Command, deps: McpCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  program
    .command("mcp")
    .description("Serves the cca MCP server on stdio (status, recommend, swap, undo) for agents.")
    .action(async () => {
      const { paths, swapper } = runtime.context();
      const clock = deps.clock ?? systemClock;
      const configStore = new AutoConfigStore(paths.autoConfigFile);
      const config = await configStore.load().catch(() => null);
      const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(deps.env));
      const osChannel = osChannelFor(deps.os, process.env, resolveExecutable);
      const notifier = createNotifier({
        runner: deps.commandRunner ?? realCommandRunner,
        settings: resolveNotifySettings(config?.notify),
        ...(osChannel === undefined ? {} : { os: osChannel }),
        writeTerminal: null,
        log: () => undefined,
        resolveExecutable,
      });
      const tools = createCcaTools({
        paths,
        swapper,
        clock,
        meterRunner: deps.meterRunner ?? realProcessRunner,
        claudeCommand: deps.claudeCommand ?? "claude",
        timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
        configStore,
        notifier,
        env: (deps.env ?? process.env) as Readonly<Record<string, string | undefined>>,
        ...(osChannel === undefined ? {} : { ask: (request) => new OsChannel(osChannel).ask(request) }),
      });
      const server = new McpServer(tools, deps.version ?? packageVersion(), (line) =>
        process.stdout.write(`${line}\n`),
      );
      await (deps.serve ?? serveStdio)(server);
    });
}
