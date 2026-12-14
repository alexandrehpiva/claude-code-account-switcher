import type { Command } from "commander";
import { OUTPUT_VERSION, PROTOCOL_VERSION, supportedFeatures } from "../app/protocol.js";
import { packageVersion } from "../core/version.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;

export interface AppCliDeps extends SwapCliDeps {
  /** Tests only: the version reported by `cca capabilities`. */
  readonly version?: string;
}

/**
 * Commands made for a graphical app that runs `cca` as a process: `capabilities`, the account commands, the
 * settings commands and the confirmation protocol. See docs/APP-PROTOCOL.md.
 */
export function registerAppCommands(program: Command, deps: AppCliDeps = {}): void {
  const { io } = createSwapRuntime(deps);

  program
    .command("capabilities")
    .description("Says which version this is and which app-protocol features it offers (read-only).")
    .option("--json", "stable JSON output")
    .action((options: { json?: boolean }) => {
      const cca = deps.version ?? packageVersion();
      const features = supportedFeatures();
      if (options.json === true) {
        io.out(
          JSON.stringify(
            { version: OUTPUT_VERSION, cca, protocol: PROTOCOL_VERSION, features },
            null,
            JSON_INDENT,
          ),
        );
        return;
      }
      io.out(`cca ${cca}, app protocol ${PROTOCOL_VERSION}`);
      io.out(`features: ${features.join(", ")}`);
    });
}
