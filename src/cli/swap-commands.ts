import { readFileSync, realpathSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import type { Readable } from "node:stream";
import { type Command, Option } from "commander";
import { AppError } from "../app/errors.js";
import { type AppRuntime, isStructured, runAppCommand } from "../app/session.js";
import { parseRecentWindowMs, runStructuredSwap } from "../app/swap-app.js";
import { autoConfigSchema } from "../auto/auto-config.js";
import { endPriorityAfterManualSwap } from "../auto/priority-manual-swap.js";
import { ErrorCode } from "../core/error-codes.js";
import { Origin } from "../core/origin.js";
import { type CcaEnv, resolvePaths } from "../core/paths.js";
import { type PlatformName, platformOf } from "../core/platform.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { createKeychain } from "../keychain/factory.js";
import { NodeProcessRunner } from "../launcher/node-process-runner.js";
import type { OsChannelDeps } from "../notify/os-channel.js";
import { RegistryStore } from "../registry/store.js";
import { registerVaultAccount } from "../registry/vault-registration.js";
import { DEFAULT_RECENT_WRITE_WINDOW_MS, SourceKind, SwapOutcome } from "../swap/constants.js";
import { SwapRefusedError } from "../swap/errors.js";
import { swapPatiently } from "../swap/patient-swap.js";
import { HotSwapper, type SwapReport } from "../swap/swapper.js";
import { SHARED_OWNER_REFUSAL } from "../swap/vault.js";
import { type LoginProcessRunner, VaultLogin } from "../swap/vault-login.js";

/** Word you type to confirm an operation on the REAL slot. */
export const CONFIRMATION_WORD = "confirm";

export interface SwapCliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface SwapCliDeps {
  readonly env?: CcaEnv;
  /** Default: the platform this process runs on. Picks the login store and the scheduler (tests inject either). */
  readonly platform?: PlatformName;
  /** Desktop notification channel. Absent = this machine's real one (unless `CCA_NOTIFY_OS=off`); null = none (tests). */
  readonly os?: OsChannelDeps | null;
  readonly io?: SwapCliIo;
  readonly clock?: ClockPort;
  /** Interactive question to the user. Defaults to readline on the terminal. */
  readonly ask?: (question: string) => Promise<string>;
  /** The default checks whether stdin is a terminal. */
  readonly isInteractive?: () => boolean;
  readonly keychainAccount?: string;
  /** The user's real home, used to detect a CCA_USER_HOME pointing at the real state. */
  readonly realHome?: string;
  readonly setExitCode?: (code: number) => void;
  /** Runs the `claude auth login` behind `cca vault login`. Defaults to a real process with inherited stdio. Tests inject a fake. */
  readonly loginRunner?: LoginProcessRunner;
  /** Your environment, passed on to the login (without the account variables). Defaults to process.env. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand?: string;
  /** Where the app writes its answers in the app mode. Default: standard input. Tests inject a stream. */
  readonly appInput?: Readable;
  /** Tests only: the random bytes of a confirmation nonce. */
  readonly appRandom?: (size: number) => Buffer;
  /** Tests only: how long a confirmation waits (ms), instead of `--confirm-timeout`. */
  readonly appConfirmTimeoutMs?: number;
  /** Tests only: the shortest recent-write window (ms) the app mode accepts. Default: the protection's own default. */
  readonly appMinRecentWindowMs?: number;
  /** Tests only: replaces the engine (e.g. with failure hooks). */
  readonly createSwapper?: (config: ConstructorParameters<typeof HotSwapper>[0]) => HotSwapper;
}

const MS_PER_SECOND = 1000;

const defaultIo: SwapCliIo = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
};

async function defaultAsk(question: string, output: NodeJS.WritableStream = process.stdout): Promise<string> {
  const rl = createInterface({ input: process.stdin, output });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export interface LiveFlags {
  live?: boolean;
}

/** Pieces shared by the commands that touch the slot (swap, vault, auto): context, authorization and output. */
export interface SwapRuntime {
  readonly io: SwapCliIo;
  setExitCode(code: number): void;
  context(recentWriteWindowMs?: number): {
    paths: ReturnType<typeof resolvePaths>;
    swapper: HotSwapper;
    touchesReal: boolean;
    keychain: ReturnType<typeof createKeychain>["keychain"];
    keychainAccount: string;
  };
  authorize(touchesReal: boolean, flags: LiveFlags, what: string): Promise<boolean>;
  /**
   * The terminal confirmation (`--live`, an interactive terminal, the typed word) as a result instead of a printed
   * refusal: `null` = allowed. `authorize` is this plus the old messages. In `--json` the question goes to stderr so
   * stdout stays one JSON document.
   */
  terminalConsent(
    touchesReal: boolean,
    flags: LiveFlags,
    what: string,
    questionTo?: NodeJS.WritableStream,
  ): Promise<AppError | null>;
  show(report: SwapReport): void;
  /** What the app protocol needs: the I/O, the clock and where the app's answers come from. */
  readonly app: AppRuntime;
  /** The shortest recent-write window (ms) the app mode accepts: an app cannot switch the protection off. */
  readonly minRecentWindowMs: number;
}

/**
 * The recent-write window of an urgent swap, from `auto.json`. The swapper is built synchronously and by every
 * command, so this reads the file synchronously and only that one field. A missing, unreadable or invalid file
 * leaves the engine default in place: a bad auto.json must not stop a manual swap.
 */
function urgentWindowFromConfig(file: string): number | undefined {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null) return undefined;
    const parsed = autoConfigSchema.shape.urgentRecentWriteMs.safeParse(
      (raw as { urgentRecentWriteMs?: unknown }).urgentRecentWriteMs,
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether two paths name the same folder, through symbolic links and trailing slashes. It decides that a temporary
 * home is not the real one, so a different spelling of the real home must not pass for a sandbox.
 */
function isSameFolder(left: string, right: string): boolean {
  const canonical = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return canonical(left) === canonical(right);
}

export function createSwapRuntime(deps: SwapCliDeps = {}): SwapRuntime {
  const io = deps.io ?? defaultIo;
  const setExitCode =
    deps.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });

  function context(recentWriteWindowMs?: number) {
    const paths = resolvePaths(deps.env);
    const selection = createKeychain(deps.env, deps.platform ?? platformOf());
    // The macOS Keychain is global, so it is always the real account. Every file backend lives under the user home:
    // the real account only when that home is the real one.
    const touchesReal =
      selection.backend === "keychain" || isSameFolder(paths.userHome, deps.realHome ?? homedir());
    const keychainAccount = deps.keychainAccount ?? userInfo().username;
    const urgentWindowMs = urgentWindowFromConfig(paths.autoConfigFile);
    const config = {
      paths,
      keychain: selection.keychain,
      keychainAccount,
      clock: deps.clock ?? systemClock,
      ...(recentWriteWindowMs === undefined ? {} : { recentWriteWindowMs }),
      ...(urgentWindowMs === undefined ? {} : { urgentRecentWriteWindowMs: urgentWindowMs }),
    };
    const swapper = deps.createSwapper === undefined ? new HotSwapper(config) : deps.createSwapper(config);
    return { paths, swapper, touchesReal, keychain: selection.keychain, keychainAccount };
  }

  async function terminalConsent(
    touchesReal: boolean,
    flags: LiveFlags,
    what: string,
    questionTo?: NodeJS.WritableStream,
  ): Promise<AppError | null> {
    if (!touchesReal) {
      return null;
    }
    if (flags.live !== true) {
      return new AppError(
        ErrorCode.LiveRequired,
        `this ${what} on the REAL Claude Code account: use --live, while you are present. To rehearse, use --dry-run.`,
      );
    }
    const interactive = (deps.isInteractive ?? (() => process.stdin.isTTY === true))();
    if (!interactive) {
      return new AppError(
        ErrorCode.NotInteractive,
        "--live mode only runs in an interactive terminal, with you present",
      );
    }
    const question = `This ${what} on the REAL account. Type "${CONFIRMATION_WORD}" to continue: `;
    const answer = await (deps.ask ?? ((text: string) => defaultAsk(text, questionTo)))(question);
    if (answer.trim() !== CONFIRMATION_WORD) {
      return new AppError(ErrorCode.NotConfirmed, "confirmation not received; nothing was done", {
        reason: "denied",
      });
    }
    return null;
  }

  async function authorize(touchesReal: boolean, flags: LiveFlags, what: string): Promise<boolean> {
    const refusal = await terminalConsent(touchesReal, flags, what);
    if (refusal === null) {
      return true;
    }
    io.err(refusal.message);
    setExitCode(2);
    return false;
  }

  function show(report: SwapReport): void {
    for (const line of report.plan ?? []) {
      io.out(`  ${line.step}. ${line.text}`);
    }
    const succeeded = [SwapOutcome.Committed, SwapOutcome.Noop, SwapOutcome.Restored].includes(
      report.outcome as typeof SwapOutcome.Committed,
    );
    for (const message of report.messages) {
      if (succeeded) {
        io.out(message);
      } else {
        io.err(message);
      }
    }
    if (report.journalId !== null) {
      io.out(`journal: ${report.journalId}`);
    }
    setExitCode(succeeded ? 0 : 1);
  }

  const app: AppRuntime = {
    io,
    setExitCode,
    clock: deps.clock ?? systemClock,
    ...(deps.appInput === undefined ? {} : { input: deps.appInput }),
    ...(deps.appRandom === undefined ? {} : { random: deps.appRandom }),
    ...(deps.appConfirmTimeoutMs === undefined ? {} : { confirmTimeoutMs: deps.appConfirmTimeoutMs }),
  };
  const minRecentWindowMs = deps.appMinRecentWindowMs ?? DEFAULT_RECENT_WRITE_WINDOW_MS;

  return { io, setExitCode, context, authorize, terminalConsent, show, app, minRecentWindowMs };
}

/**
 * Hot swap commands. On the macOS Keychain, or with CCA_USER_HOME equal to the real home (which is where the Linux
 * credentials files live), any command that reads or writes a secret requires `--live` and interactive confirmation
 * from you. In a lab setup (`file` backend and a temporary home, or the Linux backend in a temporary home) it runs
 * without `--live`.
 */
export function registerSwapCommands(program: Command, deps: SwapCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode, context, authorize, show } = runtime;

  const vault = program.command("vault").description("cca's own vault (one copy per account).");

  const registry = (paths: ReturnType<typeof resolvePaths>) => new RegistryStore(paths.registryFile);

  /** Registers the stored account in the registry (masked identity only) and tells the user. */
  async function registerInRegistry(
    paths: ReturnType<typeof resolvePaths>,
    swapper: HotSwapper,
    id: string,
    label: string | null,
  ): Promise<void> {
    const envelope = await swapper.vault.get(id);
    const outcome = await registerVaultAccount(registry(paths), {
      id,
      label,
      oauthAccount: envelope.oauthAccount,
    });
    io.out(
      outcome === "added"
        ? `account ${id} added to the registry (see it with "cca status")`
        : outcome === "updated"
          ? `account ${id} was already in the registry; identity updated`
          : `account ${id} was not registered: unreadable identity`,
    );
  }

  vault
    .command("import <id>")
    .description(
      "Copies the default slot credential into cca's vault. Refuses folders another holder still uses (use `vault login`).",
    )
    .requiredOption("--from <source>", 'account folder or "slot" (the default slot)')
    .option("--label <text>", "friendly name")
    .option(
      "--allow-shared-owner",
      "allows importing from a folder that will stay live elsewhere (two holders of the same token: risky)",
    )
    .option("--live", "confirms this is the real account, with you present")
    .action(
      async (
        id: string,
        options: { from: string; label?: string; allowSharedOwner?: boolean } & LiveFlags,
      ) => {
        const { swapper, touchesReal, paths } = context();
        const isFolder = options.from !== SourceKind.Slot;
        if (isFolder && options.allowSharedOwner !== true) {
          io.err(SHARED_OWNER_REFUSAL);
          setExitCode(1);
          return;
        }
        if (isFolder) {
          io.err(
            "WARNING: you accepted two live holders for the same refresh token. The first refresh on one side invalidates the other and forces a new login. Prefer `cca vault login`.",
          );
        }
        if (!(await authorize(touchesReal, options, "reads the credential"))) {
          return;
        }
        try {
          const source = isFolder
            ? ({ kind: SourceKind.Folder, path: options.from } as const)
            : ({ kind: SourceKind.Slot } as const);
          const result = await swapper.vault.import(id, source, options.label ?? null, {
            allowSharedOwner: options.allowSharedOwner === true,
          });
          io.out(
            `account ${result.id} stored in the vault (hash ${result.accountHash}, source ${result.source})`,
          );
          for (const warning of result.warnings) {
            io.out(`warning: ${warning}`);
          }
          await registerInRegistry(paths, swapper, id, options.label ?? null);
          setExitCode(0);
        } catch (error) {
          if (error instanceof SwapRefusedError) {
            io.err(error.message);
            setExitCode(1);
            return;
          }
          throw error;
        }
      },
    );

  vault
    .command("login <id>")
    .description(
      "Does a new, independent login (its own token) in a temporary cca folder and stores the account in the vault.",
    )
    .option("--label <text>", "friendly name")
    .option("--replace", "redoes the login of an account that is already in the vault")
    .option("--email <email>", "pre-fills the e-mail on the login page")
    .option("--sso", "log in with SSO")
    .option(
      "--live",
      "confirms this is the real login store (Keychain or credentials file), with you present",
    )
    .action(
      async (
        id: string,
        options: { label?: string; replace?: boolean; email?: string; sso?: boolean } & LiveFlags,
      ) => {
        const { swapper, touchesReal, paths, keychain, keychainAccount } = context();
        if (!(await authorize(touchesReal, options, "creates a new login and stores the credential"))) {
          return;
        }
        const login = new VaultLogin({
          paths,
          keychain,
          keychainAccount,
          vault: swapper.vault,
          runner: deps.loginRunner ?? new NodeProcessRunner(),
          baseEnv: deps.baseEnv ?? process.env,
          ...(deps.claudeCommand === undefined ? {} : { claudeCommand: deps.claudeCommand }),
        });
        io.out(
          "opening the claude login in a temporary folder; log in in the browser with the account you want to store.",
        );
        try {
          const result = await login.login(id, {
            label: options.label ?? null,
            replace: options.replace === true,
            ...(options.email === undefined ? {} : { email: options.email }),
            ...(options.sso === true ? { sso: true } : {}),
          });
          io.out(
            `account ${result.id} stored in the vault (hash ${result.accountHash}, independent login; temporary folder deleted)`,
          );
          await registerInRegistry(paths, swapper, id, options.label ?? null);
          setExitCode(0);
        } catch (error) {
          if (error instanceof SwapRefusedError) {
            io.err(error.message);
            setExitCode(1);
            return;
          }
          throw error;
        }
      },
    );

  vault
    .command("list")
    .description("Lists the vault accounts and the state of each (no secrets).")
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      const { swapper } = context();
      const external = await swapper.syncWithSlot();
      if (external !== null && options.json !== true) {
        io.out(external);
      }
      const state = await swapper.loadState();
      const rows = Object.entries(state.accounts).map(([id, entry]) => ({
        id,
        hash: entry.accountHash,
        state: entry.state,
        vaultCopyObsolete: entry.vaultObsolete,
        active: state.activeAccountId === id,
        source: entry.source,
      }));
      if (options.json === true) {
        io.out(JSON.stringify({ activeAccountId: state.activeAccountId, accounts: rows }, null, 2));
        return;
      }
      if (rows.length === 0) {
        io.out("the vault is empty");
        return;
      }
      for (const row of rows) {
        io.out(
          `${row.active ? "*" : " "} ${row.id}  hash ${row.hash}  ${row.state === "active" ? "active in slot" : "parked"}${row.vaultCopyObsolete ? " (vault copy is only a backup)" : ""}`,
        );
      }
    });

  program
    .command("swap [id]")
    .description("Hot-swaps the active account of the default slot (credential and identity together).")
    .option("--dry-run", "shows the plan without touching anything")
    .option("--undo", "undoes the last swap (goes back to the outgoing account)")
    .option("--restore <journal>", "restores the slot from a swap backup (manual use)")
    .option(
      "--recent-window-ms <ms>",
      "window (ms) of recent slot writes that blocks the swap; 0 disables it",
    )
    .option(
      "--wait <seconds>",
      "for up to this many seconds, queue when another swap holds the lock and retry when open sessions wrote the slot a moment ago, instead of refusing at once (default 0)",
    )
    .option("--live", "confirms this is the real account, with you present")
    .option(
      "--json",
      "print one JSON object (outcome, from, to, journalId, messages); a failure is an error envelope",
    )
    .addOption(
      new Option(
        "--events <format>",
        "app mode: event lines on stdout, the owner's confirmation read from standard input (see docs/APP-PROTOCOL.md)",
      ).choices(["jsonl"]),
    )
    .option("--confirm-timeout <seconds>", "app mode: how long to wait for the confirmation (default 120)")
    .action(
      async (
        id: string | undefined,
        options: {
          dryRun?: boolean;
          undo?: boolean;
          restore?: string;
          recentWindowMs?: string;
          wait?: string;
          json?: boolean;
          events?: string;
          confirmTimeout?: string;
        } & LiveFlags,
      ) => {
        if (isStructured(options)) {
          await runAppCommand(
            runtime.app,
            options,
            (app) =>
              runStructuredSwap(runtime, app, {
                id,
                undo: options.undo === true,
                dryRun: options.dryRun === true,
                restore: options.restore !== undefined,
                waitSeconds: options.wait === undefined ? 0 : Number(options.wait),
                live: options.live === true,
                ...(options.recentWindowMs === undefined
                  ? {}
                  : { recentWindowMsText: options.recentWindowMs }),
              }),
            (payload) => [JSON.stringify(payload)],
          );
          return;
        }
        const recentWindowMs =
          options.recentWindowMs === undefined ? undefined : parseRecentWindowMs(options.recentWindowMs);
        if (recentWindowMs === null) {
          io.err("--recent-window-ms must be a whole number of milliseconds, zero or more");
          setExitCode(2);
          return;
        }
        if (options.undo === true && options.dryRun === true) {
          io.err("--undo and --dry-run cannot be combined: --undo would really undo the last swap");
          setExitCode(2);
          return;
        }
        const { swapper, touchesReal, paths } = context(recentWindowMs);
        /** A manual swap ends the priority in force, unless it went to the priority account. */
        const showAndEndPriority = async (report: SwapReport): Promise<void> => {
          show(report);
          if (report.outcome !== SwapOutcome.Committed) return;
          const ended = await endPriorityAfterManualSwap(
            paths,
            deps.clock ?? systemClock,
            report.to,
            Origin.ManualSwap,
          );
          if (ended !== null) io.out(`This ended the priority of ${ended.accountId}.`);
        };
        const waitSeconds = options.wait === undefined ? 0 : Number(options.wait);
        if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
          io.err("--wait must be a number of seconds, zero or more");
          setExitCode(2);
          return;
        }
        if (options.undo === true) {
          if (!(await authorize(touchesReal, options, "swaps the active account"))) {
            return;
          }
          await showAndEndPriority(await swapper.undo());
          return;
        }
        if (options.restore !== undefined) {
          if (!(await authorize(touchesReal, options, "restores the credential"))) {
            return;
          }
          show(await swapper.restore(options.restore));
          return;
        }
        if (id === undefined) {
          io.err("specify the target account: cca swap <id> [--dry-run]");
          setExitCode(2);
          return;
        }
        if (options.dryRun === true) {
          show(await swapper.plan(id));
          return;
        }
        if (!(await authorize(touchesReal, options, "swaps the active account"))) {
          return;
        }
        await showAndEndPriority(await swapPatiently(swapper, id, { waitMs: waitSeconds * MS_PER_SECOND }));
      },
    );

  program
    .command("swap-log")
    .description("Shows the swap journal (no secrets).")
    .option("--json", "stable JSON output")
    .action(async (options: { json?: boolean }) => {
      const { swapper } = context();
      const records = await swapper.listJournal();
      if (options.json === true) {
        io.out(JSON.stringify(records, null, 2));
        return;
      }
      for (const record of records) {
        io.out(
          `${record.id}  ${record.kind}  ${record.from ?? "-"} -> ${record.to ?? "-"}  ${record.outcome}  [${record.origin ?? "unknown"}]${record.reason === null ? "" : `  (${record.reason})`}`,
        );
      }
    });
}
