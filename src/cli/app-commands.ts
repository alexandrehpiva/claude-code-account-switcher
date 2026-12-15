import { type Command, Option } from "commander";
import {
  type AccountAppDeps,
  DEFAULT_LOGIN_TIMEOUT_MS,
  runAccountAdd,
  runAccountRemove,
  runAccountRename,
  runAccountSetAutoSwap,
  runAccountSetClass,
} from "../app/account-app.js";
import { recordAppAction } from "../app/audit.js";
import { AppError } from "../app/errors.js";
import { type LoginSpawner, nodeLoginSpawner } from "../app/login-driver.js";
import { OUTPUT_VERSION, PROTOCOL_VERSION, supportedFeatures } from "../app/protocol.js";
import { EVENTS_FORMAT, runAppCommand } from "../app/session.js";
import { readSettings, setSetting, settingsSchema, shownValue } from "../app/settings.js";
import { type SignalSource, withTermination } from "../app/termination.js";
import { ErrorCode } from "../core/error-codes.js";
import { searchPathOf } from "../core/paths.js";
import { packageVersion } from "../core/version.js";
import { PolicyStore } from "../policy/policy-store.js";
import { policySchema } from "../policy/schema.js";
import { createSwapRuntime, type LiveFlags, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;

export interface AppCliDeps extends SwapCliDeps {
  /** Tests only: the version reported by `cca capabilities`. */
  readonly version?: string;
  /** Tests only: replaces the real `claude auth login` process of `cca account add`. */
  readonly loginSpawner?: LoginSpawner;
  /** Tests only: how long one sign-in may take (ms). */
  readonly loginTimeoutMs?: number;
  /** Tests only: where the stop signals come from (default: the process), how the process ends, and the grace period. */
  readonly signalSource?: SignalSource;
  readonly exitProcess?: (code: number) => void;
  readonly terminationGraceMs?: number;
  /** Tests only: how often the app's messages are looked at during a sign-in (ms). */
  readonly loginPollMs?: number;
}

interface AppFlags {
  json?: boolean;
  events?: string;
  confirmTimeout?: string;
}

const eventsOption = (): Option =>
  new Option(
    "--events <format>",
    "app mode: event lines on stdout, the owner's confirmation read from standard input (see docs/APP-PROTOCOL.md)",
  ).choices([EVENTS_FORMAT]);

function withAppOptions(command: Command): Command {
  return command
    .option("--json", "print one JSON object; a failure is an error envelope")
    .addOption(eventsOption())
    .option("--confirm-timeout <seconds>", "app mode: how long to wait for the confirmation (default 120)");
}

/**
 * Commands made for a graphical app that runs `cca` as a process: `capabilities`, the account commands, the
 * settings commands and the confirmation protocol. See docs/APP-PROTOCOL.md.
 */
export function registerAppCommands(program: Command, deps: AppCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io } = runtime;
  const accountDeps = (): AccountAppDeps => ({
    runtime,
    baseEnv: deps.baseEnv ?? process.env,
    claudeCommand: deps.claudeCommand,
    spawner: deps.loginSpawner ?? nodeLoginSpawner,
    loginTimeoutMs: deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    loginPollMs: deps.loginPollMs,
  });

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

  const account = program
    .command("account")
    .description("Add, rename, re-login and remove accounts, for apps (JSON and events).");

  withAppOptions(
    account
      .command("add <id>")
      .description(
        "Adds an account with two browser sign-ins (the stored login and the measurement login). Needs --events jsonl: the owner confirms in the app and the code a sign-in page may show comes on standard input.",
      )
      .option("--class <class>", "work or personal (required for a new account)")
      .option("--label <name>", "friendly name (required for a new account)")
      .option("--replace", "sign in again to an account that already exists and replace its login")
      .option("--email <email>", "pre-fills the e-mail on the sign-in page")
      .option("--sso", "sign in with SSO"),
  ).action(
    async (
      id: string,
      options: AppFlags & {
        class?: string;
        label?: string;
        replace?: boolean;
        email?: string;
        sso?: boolean;
      },
    ) => {
      // A stop signal (SIGTERM, SIGINT, SIGHUP) stops the browser sign-in, deletes its folders and then ends the process.
      await withTermination(
        {
          ...(deps.signalSource === undefined ? {} : { source: deps.signalSource }),
          ...(deps.exitProcess === undefined ? {} : { exit: deps.exitProcess }),
          ...(deps.terminationGraceMs === undefined ? {} : { graceMs: deps.terminationGraceMs }),
        },
        (abort) =>
          runAppCommand(
            runtime.app,
            options,
            (app) =>
              runAccountAdd({ ...accountDeps(), abort }, app, {
                id,
                accountClass: options.class,
                label: options.label,
                replace: options.replace === true,
                email: options.email,
                sso: options.sso === true,
              }),
            (payload) => [`account ${payload.id} added`],
          ),
      );
    },
  );

  withAppOptions(
    account.command("rename <id> <label>").description("Changes the name shown for an account."),
  ).action(async (id: string, label: string, options: AppFlags) => {
    await runAppCommand(
      runtime.app,
      options,
      (app) => runAccountRename(accountDeps(), app, id, label),
      (payload) => [`account ${payload.id} is now called ${payload.label}`],
    );
  });

  withAppOptions(
    account
      .command("set-class <id> <class>")
      .description("Sets the class (work or personal) the folder policy uses."),
  ).action(async (id: string, accountClass: string, options: AppFlags) => {
    await runAppCommand(
      runtime.app,
      options,
      (app) => runAccountSetClass(accountDeps(), app, id, accountClass),
      (payload) => [`account ${payload.id} is now class ${payload.class}`],
    );
  });

  withAppOptions(
    account
      .command("set-auto-swap <id> <value>")
      .description(
        "on or off: off keeps the account from ever being chosen as an automatic destination (it stays usable by hand and by a priority).",
      ),
  ).action(async (id: string, value: string, options: AppFlags) => {
    await runAppCommand(
      runtime.app,
      options,
      (app) => runAccountSetAutoSwap(accountDeps(), app, id, value),
      (payload) => [`account ${payload.id} automatic swap is ${payload.autoSwap ? "on" : "off"}`],
    );
  });

  withAppOptions(
    account
      .command("remove <id>")
      .description(
        "Removes an account from cca (its vault item and the measurement login cca made). Never touches the default login. Refuses the active account. In app mode the owner confirms in the app; in a terminal on the real login it needs --live and the typed word.",
      )
      .option("--live", "terminal only: confirms this is the real login store, with you present"),
  ).action(async (id: string, options: AppFlags & LiveFlags) => {
    await runAppCommand(
      runtime.app,
      options,
      (app) => runAccountRemove(accountDeps(), app, id, options.live === true),
      (payload) => [`account ${payload.id} removed`],
    );
  });

  const settings = program
    .command("settings")
    .description("Reads and changes the settings of auto-swap, wake and notifications, for apps.");
  settings
    .command("schema")
    .description(
      "Lists every setting: type, limits, default and whether changing it needs the owner's confirmation.",
    )
    .option("--json", "stable JSON output")
    .action(async (options: AppFlags) => {
      await runAppCommand(
        runtime.app,
        options,
        async () => settingsSchema(),
        (payload) => payload.settings.map((entry) => String(entry.key)),
      );
    });
  settings
    .command("get [key]")
    .description("Shows the value of one setting, or of all of them, with the default of each (read-only).")
    .option("--json", "stable JSON output")
    .action(async (key: string | undefined, options: AppFlags) => {
      await runAppCommand(
        runtime.app,
        options,
        () =>
          readSettings(
            runtime.context().paths,
            (deps.env ?? process.env) as Readonly<Record<string, string | undefined>>,
            key,
          ),
        (payload) => payload.settings.map((entry) => `${entry.key}=${shownValue(entry.value)}`),
      );
    });
  withAppOptions(
    settings
      .command("set <key> <value>")
      .description(
        "Changes one setting after validating it. A setting that gives cca power to act on its own (autoSwap=true, wake.mode=resume, wake.prompt) needs --events jsonl: the owner confirms in the app.",
      ),
  ).action(async (key: string, value: string, options: AppFlags) => {
    await runAppCommand(
      runtime.app,
      options,
      (app) =>
        setSetting(
          {
            paths: runtime.context().paths,
            clock: runtime.app.clock,
            searchDirs: searchPathOf(deps.env),
          },
          app,
          key,
          value,
        ),
      (payload) => [`${payload.key}=${shownValue(payload.value)}`],
    );
  });

  const policy = program.commands.find((command) => command.name() === "policy");
  policy
    ?.command("set")
    .description(
      "Replaces policy.json with the policy given as JSON (validated first; nothing is written if it is not valid).",
    )
    .requiredOption("--policy <json>", "the whole policy, as JSON")
    .option("--json", "print one JSON object; a failure is an error envelope")
    .addOption(eventsOption())
    .action(async (options: AppFlags & { policy: string }) => {
      await runAppCommand(
        runtime.app,
        options,
        async (app) => {
          const { paths } = runtime.context();
          let raw: unknown;
          try {
            raw = JSON.parse(options.policy);
          } catch {
            throw new AppError(ErrorCode.InvalidValue, "--policy is not valid JSON.");
          }
          if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const { isProposal: _ignored, ...rest } = raw as Record<string, unknown>;
            raw = rest;
          }
          const checked = policySchema.safeParse(raw);
          if (!checked.success) {
            const where = checked.error.issues
              .slice(0, 3)
              .map((issue) => issue.path.join(".") || "(root)")
              .join(", ");
            throw new AppError(
              ErrorCode.InvalidValue,
              `the policy has an unexpected format (fields: ${where}).`,
            );
          }
          await new PolicyStore(paths.policyFile).init(checked.data, true);
          if (app.appMode) {
            await recordAppAction(paths, runtime.app.clock, {
              action: "policy-set",
              reason: "policy replaced",
              message: "Folder policy replaced from the app",
            });
          }
          return { version: OUTPUT_VERSION, ok: true, folderRules: checked.data.folderRules.length };
        },
        () => ["policy saved"],
      );
    });
}
