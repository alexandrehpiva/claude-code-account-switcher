#!/usr/bin/env node
import { Command } from "commander";
import { registerAutoCommands } from "./auto-commands.js";
import { registerGuardCommands } from "./guard-commands.js";
import { registerLauncherCommands } from "./launcher-commands.js";
import { registerMcpCommands } from "./mcp-commands.js";
import { registerNotifyCommands } from "./notify-commands.js";
import { registerRegistryCommands } from "./registry-commands.js";
import { registerRouterCommands } from "./router-commands.js";
import { registerSwapCommands } from "./swap-commands.js";
import { registerUpdateCommands } from "./update-commands.js";
import { registerUsageCommands } from "./usage-commands.js";
import { registerWakeCommands } from "./wake-commands.js";

const program = new Command("cca").description(
  "Claude Code accounts: registry, usage, launcher and hot swap.",
);
registerRegistryCommands(program);
registerLauncherCommands(program);
registerSwapCommands(program);
registerAutoCommands(program);
registerGuardCommands(program);
registerRouterCommands(program);
registerWakeCommands(program);
registerMcpCommands(program);
registerUpdateCommands(program);
registerNotifyCommands(program);
registerUsageCommands(program);
await program.parseAsync(process.argv);
