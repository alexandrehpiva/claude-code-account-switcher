#!/usr/bin/env node
import { Command } from "commander";
import { registerAutoCommands } from "./auto-commands.js";
import { registerGuardCommands } from "./guard-commands.js";
import { registerLauncherCommands } from "./launcher-commands.js";
import { registerRegistryCommands } from "./registry-commands.js";
import { registerRouterCommands } from "./router-commands.js";
import { registerSwapCommands } from "./swap-commands.js";

const program = new Command("cca").description(
  "Claude Code accounts: registry, usage, launcher and hot swap.",
);
registerRegistryCommands(program);
registerLauncherCommands(program);
registerSwapCommands(program);
registerAutoCommands(program);
registerGuardCommands(program);
registerRouterCommands(program);
await program.parseAsync(process.argv);
