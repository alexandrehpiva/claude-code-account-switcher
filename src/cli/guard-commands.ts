import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { type AutoConfig, AutoConfigStore } from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import { CommandNotifier, type Notifier } from "../auto/notifier.js";
import { executableFinder, fileExistsAt } from "../auto/schedule.js";
import { searchPathOf } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { discoverBinaries } from "../guard/binaries.js";
import { type CheckReport, runGuardCheck, VersionStatus } from "../guard/check.js";
import type { STATIC_MARKS } from "../guard/constants.js";
import { GuardService } from "../guard/guard-service.js";
import { type DetachedLauncher, healOnce, realDetachedLauncher } from "../guard/heal.js";
import { type LabRunner, ScriptLabRunner } from "../guard/lab-runner.js";
import { type ScanResult, scanBinaryForMarks } from "../guard/mark-scanner.js";
import {
  type GuardScheduleContext,
  installGuardSchedule,
  uninstallGuardSchedule,
} from "../guard/schedule.js";
import type { AccountChooser } from "../launcher/ports.js";
import { UserFacingError } from "../registry/user-error.js";
import { stableNodePath } from "./auto-commands.js";
import { createDefaultLauncherDeps } from "./launcher-commands.js";
import { createSwapRuntime, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;

const NO_CHOOSER_MESSAGE =
  "A escolha automática de conta não está ligada; a autocorreção não consegue checar contas com folga.";

export interface GuardCliDeps extends SwapCliDeps {
  /** Programas externos (`claude --version`, `git`, `launchctl`, aviso). Padrão: os reais; testes injetam um fake. */
  readonly commandRunner?: CommandRunner;
  /** Só testes: troca o envio do aviso. Padrão: `notify.command` do auto.json. */
  readonly notifier?: Notifier;
  /** `~/.vscode/extensions`. */
  readonly extensionsDir?: string;
  /** Acha `claude`/`wa` no PATH. Padrão: procura no PATH. */
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly fileExists?: (file: string) => Promise<boolean>;
  readonly listDirectory?: (directory: string) => Promise<readonly string[]>;
  readonly resolvePath?: (file: string) => Promise<string>;
  /** Só testes: troca a leitura dos bytes do binário. */
  readonly scan?: (file: string, marks: typeof STATIC_MARKS) => Promise<ScanResult>;
  /** Só testes: troca o laboratório (contas fictícias + `claude` real). */
  readonly lab?: LabRunner;
  /** Só testes: troca a escolha de conta com folga da autocorreção. Padrão: a do `cca run --auto`. */
  readonly chooser?: AccountChooser;
  /** Só testes: troca o lançamento em segundo plano da autocorreção. */
  readonly launcher?: DetachedLauncher;
  /** Repositório do cca. Padrão: o que contém este arquivo (dist/ ou src/). */
  readonly repoRoot?: string;
  /** Pasta do worktree da autocorreção. Padrão: `<repo>/../claude-accounts-wt`. */
  readonly worktreeRoot?: string;
  readonly mainScript?: string;
  readonly nodePath?: string;
  readonly uid?: number;
  /** Caminho do `.plist` do vigia. */
  readonly launchAgentFile?: string;
}

/** `cca guard`: vigia que checa o Claude Code novo sem LLM, pausa a troca se algo quebrou e tenta se corrigir. */
export function registerGuardCommands(program: Command, deps: GuardCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode } = runtime;
  const clock = deps.clock ?? systemClock;
  const commands = deps.commandRunner ?? realCommandRunner;

  const repoRoot = deps.repoRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const mainScript = deps.mainScript ?? join(repoRoot, "dist", "cli", "main.js");
  const nodePath = deps.nodePath ?? stableNodePath(process.execPath);
  const env = deps.env ?? process.env;
  const extensionsDir = deps.extensionsDir ?? join(env.CCA_USER_HOME ?? homedir(), ".vscode", "extensions");
  const resolveExecutable = deps.resolveExecutable ?? executableFinder(searchPathOf(env));
  const fileExists = deps.fileExists ?? fileExistsAt;

  async function loadConfig(authFile: string): Promise<AutoConfig | null> {
    try {
      return await new AutoConfigStore(authFile).load();
    } catch {
      return null;
    }
  }

  function healChooser(): AccountChooser {
    const chooser = deps.chooser ?? createDefaultLauncherDeps().chooser;
    if (chooser === undefined) throw new UserFacingError(NO_CHOOSER_MESSAGE);
    return chooser;
  }

  async function service(): Promise<{
    guard: GuardService;
    paths: ReturnType<typeof runtime.context>["paths"];
  }> {
    const { paths } = runtime.context();
    const config = await loadConfig(paths.autoConfigFile);
    const notifier =
      deps.notifier ?? (config?.notify == null ? null : new CommandNotifier(commands, config.notify.command));
    const stamp = (line: string): void => io.out(`[${clock.now().toISOString()}] ${line}`);
    return { guard: new GuardService({ paths, clock, notifier, log: stamp }), paths };
  }

  const guard = program
    .command("guard")
    .description(
      "Vigia do Claude Code: confere versão nova sem LLM, pausa a troca se algo quebrou, tenta se corrigir.",
    );

  guard
    .command("check")
    .description(
      "Confere os binários do Claude Code (PATH e extensão do VS Code), sem LLM. Versão já verificada sai rápido.",
    )
    .option("--force", "refaz a verificação de todas as versões, inclusive as já verificadas")
    .option("--no-heal", "não dispara a autocorreção depois de pausar")
    .option("--json", "saída estável em JSON")
    .action(async (options: { force?: boolean; heal: boolean; json?: boolean }) => {
      try {
        const { guard: guardService, paths } = await service();
        const stamp = (line: string): void => {
          if (options.json !== true) io.out(`[${clock.now().toISOString()}] ${line}`);
        };
        const report = await runGuardCheck(
          {
            service: guardService,
            clock,
            discover: () =>
              discoverBinaries({
                commands,
                resolveExecutable,
                extensionsDir,
                fileExists,
                ...(deps.listDirectory === undefined ? {} : { listDirectory: deps.listDirectory }),
                ...(deps.resolvePath === undefined ? {} : { resolvePath: deps.resolvePath }),
              }),
            scan: deps.scan ?? scanBinaryForMarks,
            lab:
              deps.lab ??
              new ScriptLabRunner({
                repoRoot,
                nodePath,
                baseEnv: { PATH: env.PATH, HOME: env.CCA_USER_HOME ?? homedir() },
              }),
            log: stamp,
            willHeal: options.heal,
          },
          { force: options.force === true },
        );
        let healMessage: string | null = null;
        const state = await guardService.store.load();
        if (options.heal && state.paused !== null && state.paused.version !== null) {
          const healed = await healOnce({
            paths,
            clock,
            service: guardService,
            commands,
            launcher: deps.launcher ?? realDetachedLauncher,
            chooser: healChooser(),
            repoRoot,
            worktreeRoot: deps.worktreeRoot ?? join(repoRoot, "..", "claude-accounts-wt"),
            nodePath,
            mainScript,
            log: stamp,
          });
          healMessage = healed.message;
        }
        if (options.json === true) {
          io.out(
            JSON.stringify(
              { version: 1, ...report, paused: (await guardService.store.load()).paused, heal: healMessage },
              null,
              JSON_INDENT,
            ),
          );
        } else {
          printReport(report, healMessage);
        }
        setExitCode(report.ok ? 0 : 1);
      } catch (error) {
        io.err(
          error instanceof UserFacingError ? error.message : "o vigia não conseguiu terminar a checagem",
        );
        setExitCode(1);
      }
    });

  function printReport(report: CheckReport, healMessage: string | null): void {
    if (report.versions.length === 0) io.out("Nenhum binário do Claude Code encontrado; nada a conferir.");
    for (const item of report.versions) {
      const label: Record<string, string> = {
        [VersionStatus.VerifiedBefore]: "já verificada antes",
        [VersionStatus.Verified]: "verificada agora: ok",
        [VersionStatus.Failed]: `FALHOU agora (${item.failure ?? "?"})`,
        [VersionStatus.FailedBefore]: `já tinha falhado (${item.failure ?? "?"}); use --force para refazer`,
      };
      io.out(`Claude Code ${item.version} (${item.source}): ${label[item.status] ?? item.status}`);
      if (item.status === VersionStatus.Failed && item.diagnostic !== null) io.out(`  ${item.diagnostic}`);
    }
    if (healMessage !== null) io.out(healMessage);
  }

  guard
    .command("status")
    .description("Mostra versões verificadas, se a troca está pausada e por quê.")
    .option("--json", "saída estável em JSON")
    .action(async (options: { json?: boolean }) => {
      const { guard: guardService } = await service();
      const state = await guardService.store.load();
      if (options.json === true) {
        io.out(JSON.stringify(state, null, JSON_INDENT));
        return;
      }
      io.out(
        state.paused === null
          ? "Troca automática: LIVRE (o vigia não pausou)."
          : `Troca automática: PAUSADA pelo vigia desde ${state.paused.at} (${state.paused.reason}${state.paused.version === null ? "" : `, Claude Code ${state.paused.version}`}).`,
      );
      if (state.paused !== null) io.out(`  ${state.paused.detail}`);
      io.out(
        state.lastCheck === null
          ? "Último check: nunca rodou."
          : `Último check: ${state.lastCheck.at}, ${state.lastCheck.ok ? "passou" : "NÃO passou"} (${state.lastCheck.versions.join(", ") || "sem binários"}).`,
      );
      for (const [version, entry] of Object.entries(state.verified)) {
        io.out(`  ${version}: ${entry.ok ? "ok" : `falhou (${entry.failure ?? "?"})`} em ${entry.at}`);
      }
      if (state.healed.length > 0) io.out(`Autocorreção já tentada para: ${state.healed.join(", ")}.`);
    });

  guard
    .command("resume")
    .description("Religa a troca automática pausada, só se o último check passou.")
    .action(async () => {
      const { guard: guardService } = await service();
      const result = await guardService.resume();
      (result.ok ? io.out : io.err)(result.message);
      setExitCode(result.ok ? 0 : 1);
    });

  guard
    .command("heal")
    .description("Dispara em segundo plano a sessão de autocorreção (só pausado, uma vez por versão).")
    .action(async () => {
      const { guard: guardService, paths } = await service();
      const result = await healOnce({
        paths,
        clock,
        service: guardService,
        commands,
        launcher: deps.launcher ?? realDetachedLauncher,
        chooser: healChooser(),
        repoRoot,
        worktreeRoot: deps.worktreeRoot ?? join(repoRoot, "..", "claude-accounts-wt"),
        nodePath,
        mainScript,
        log: (line) => io.out(line),
      });
      (result.started ? io.out : io.err)(result.message);
      setExitCode(result.started ? 0 : 1);
    });

  guard
    .command("notify")
    .description("Envia um aviso curto pelo notify.command do auto.json (usado pela sessão de autocorreção).")
    .requiredOption("--text <texto>", "texto do aviso, em português, sem segredo")
    .action(async (options: { text: string }) => {
      const { guard: guardService } = await service();
      const sent = await guardService.notify(options.text);
      setExitCode(sent ? 0 : 1);
    });

  async function scheduleContext(): Promise<GuardScheduleContext> {
    const { paths } = runtime.context();
    const extraEnv: Record<string, string> = {};
    for (const key of [
      "CCA_HOME",
      "CCA_USER_HOME",
      "CCA_KEYCHAIN_BACKEND",
      "CCA_LAB_KEYCHAIN_DIR",
    ] as const) {
      const value = env[key];
      if (value !== undefined) extraEnv[key] = value;
    }
    const uid = deps.uid ?? process.getuid?.();
    if (uid === undefined) throw new UserFacingError("não consegui descobrir o seu uid para o launchctl");
    return {
      commands,
      plistFile: deps.launchAgentFile ?? paths.guardLaunchAgentFile,
      nodePath,
      mainScript,
      logFile: paths.guardLogFile,
      uid,
      extraEnv,
      resolveExecutable,
      fileExists,
      extensionsDir,
      resolvePath: deps.resolvePath ?? realpath,
    };
  }

  guard
    .command("install-schedule")
    .description(
      "Agenda o vigia no launchd: ao entrar no Mac, de hora em hora e quando o binário do claude ou a pasta de extensões do VS Code mudar.",
    )
    .action(async () => {
      try {
        const { paths } = runtime.context();
        const config = await loadConfig(paths.autoConfigFile);
        const result = await installGuardSchedule(await scheduleContext(), {
          claudeProgram: deps.claudeCommand ?? "claude",
          notifyProgram: config?.notify?.command[0] ?? null,
        });
        for (const message of result.messages) (result.ok ? io.out : io.err)(message);
        setExitCode(result.ok ? 0 : 1);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui agendar o vigia");
        setExitCode(1);
      }
    });

  guard
    .command("uninstall-schedule")
    .description("Descarrega e remove o agendamento do vigia.")
    .action(async () => {
      try {
        const result = await uninstallGuardSchedule(await scheduleContext());
        for (const message of result.messages) io.out(message);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui desagendar o vigia");
        setExitCode(1);
      }
    });
}
