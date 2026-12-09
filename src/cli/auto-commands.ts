import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Command, Option } from "commander";
import {
  type AutoConfig,
  AutoConfigStore,
  DEFAULT_HARVEST_MIN_SLACK_PERCENT,
  DEFAULT_HARVEST_WEEK_HOURS,
  DEFAULT_MIN_CANDIDATE_SLACK_PERCENT,
  DEFAULT_NEAR_RESET_CEILING_PERCENT,
  DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES,
  DEFAULT_NEAR_RESET_WEEK_HOURS,
  DEFAULT_PROJECTION_HORIZON_MINUTES,
  DEFAULT_PROJECTION_LOOKBACK_MINUTES,
  DEFAULT_THRESHOLD_PERCENT,
  defaultAutoConfig,
  isUnattendedAllowed,
} from "../auto/auto-config.js";
import { type CommandRunner, realCommandRunner } from "../auto/command-runner.js";
import type { Notifier } from "../auto/notifier.js";
import {
  DEFAULT_INTERVAL_SECONDS,
  executableFinder,
  fileExistsAt,
  installSchedule,
  MIN_INTERVAL_SECONDS,
  type ScheduleContext,
  uninstallSchedule,
} from "../auto/schedule.js";
import { formatSimulation, simulateUnattended, simulationJson } from "../auto/simulate.js";
import { runUnattendedCycle, type Sleep } from "../auto/unattended-run.js";
import { resolvePaths, searchPathOf } from "../core/paths.js";
import { systemClock } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import {
  AutoAction,
  type AutoDecision,
  DEFAULT_SWITCH_THRESHOLD_PERCENT,
  decideAuto,
} from "../integration/auto-decision.js";
import { type CcaEvent, EventLog, EventType } from "../integration/events.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE } from "../meter/time.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { PolicyStore } from "../policy/policy-store.js";
import { RESERVATION_HOLDERS, ReservationStore } from "../registry/reservations.js";
import { UserFacingError } from "../registry/user-error.js";
import { SwapOutcome } from "../swap/constants.js";
import { createSwapRuntime, type LiveFlags, type SwapCliDeps } from "./swap-commands.js";

const JSON_INDENT = 2;
const MAX_PERCENT = 100;
const NOT_AUTHORIZED = "not-authorized";

export interface AutoCliDeps extends SwapCliDeps {
  /** Processo do `claude -p /usage` (só com `--measure`). Padrão: o real. */
  readonly meterRunner?: ProcessRunner;
  readonly timeZone?: string;
  readonly cwd?: string;
  /** Programas externos (`ps`, `lsof`, `launchctl`, aviso). Padrão: os reais; testes injetam um fake. */
  readonly commandRunner?: CommandRunner;
  /** Só testes: troca o envio do aviso da troca automática. */
  readonly notifier?: Notifier;
  /** Só testes: espera entre as tentativas da troca recusada por escrita recente. Padrão: `setTimeout` real. */
  readonly sleep?: Sleep;
  /** Caminho do `.plist` do agendamento. Padrão: `~/Library/LaunchAgents/com.claude-accounts.auto.plist`. */
  readonly launchAgentFile?: string;
  /** Script `dist/cli/main.js` gravado no agendamento. */
  readonly mainScript?: string;
  /** Node gravado no agendamento. Padrão: `process.execPath`. */
  readonly nodePath?: string;
  readonly uid?: number;
  /** Acha `wa`/`claude` ao agendar. Padrão: procura no PATH. */
  readonly resolveExecutable?: (name: string) => Promise<string | null>;
  readonly fileExists?: (file: string) => Promise<boolean>;
}

/** Parâmetro numérico da troca inteligente (ADR docs/TROCA-INTELIGENTE.md) que o `enable` aceita. */
interface SmartSwapParameter {
  readonly flag: string;
  readonly description: string;
  readonly key:
    | "nearResetFiveHourMinutes"
    | "nearResetWeekHours"
    | "nearResetCeilingPercent"
    | "minCandidateSlackPercent"
    | "projectionHorizonMinutes"
    | "projectionLookbackMinutes"
    | "harvestWeekHours"
    | "harvestMinSlackPercent";
  readonly min: number;
  /** null = sem teto (minutos e horas). */
  readonly max: number | null;
}

const SMART_SWAP_PARAMETERS: readonly SmartSwapParameter[] = [
  {
    flag: "--near-reset-5h-min <minutos>",
    description: "reset da janela de 5 h a até isto (min) conta como perto: segue na ativa até o teto",
    key: "nearResetFiveHourMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--near-reset-week-h <horas>",
    description: "reset da semana a até isto (h) conta como perto: segue na ativa até o teto",
    key: "nearResetWeekHours",
    min: 0,
    max: null,
  },
  {
    flag: "--near-reset-ceiling <percentual>",
    description: "com o reset perto, até onde (em %) segue na ativa",
    key: "nearResetCeilingPercent",
    min: 1,
    max: MAX_PERCENT,
  },
  {
    flag: "--min-candidate-slack <percentual>",
    description: "folga mínima (em %) para uma conta ser destino",
    key: "minCandidateSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
  {
    flag: "--projection-horizon-min <minutos>",
    description: "horizonte (min) da projeção de consumo da ativa",
    key: "projectionHorizonMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--projection-lookback-min <minutos>",
    description: "quanto do histórico (min) entra no ritmo de consumo",
    key: "projectionLookbackMinutes",
    min: 0,
    max: null,
  },
  {
    flag: "--harvest-week-h <horas>",
    description: "semana de outra conta resetando em até isto (h) vale colher a sobra dela antes",
    key: "harvestWeekHours",
    min: 0,
    max: null,
  },
  {
    flag: "--harvest-min-slack <percentual>",
    description: "sobra mínima (em %) da semana que vai resetar para valer a colheita",
    key: "harvestMinSlackPercent",
    min: 0,
    max: MAX_PERCENT,
  },
];

interface AutoOptions extends LiveFlags {
  folder?: string;
  threshold: string;
  holder?: string;
  measure?: boolean;
  apply?: boolean;
  unattended?: boolean;
  fresh?: boolean;
  json?: boolean;
  recentWindowMs?: string;
}

/**
 * `cca auto`: decide, com base no uso medido e na política, se a conta ativa no slot deve ser trocada, mostra o
 * plano e grava a decisão em `events.jsonl`. Sem `--apply` nunca troca nada. Com `--apply` chama a troca da onda 3
 * e herda as mesmas exigências (`--live` + confirmação interativa para o slot real).
 *
 * Sem o dono presente: `--apply --unattended` (exige `cca auto enable`) e o agendamento `install-schedule`.
 */
export function registerAutoCommands(program: Command, deps: AutoCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode } = runtime;
  const clock = deps.clock ?? systemClock;

  const auto = program
    .command("auto")
    .description(
      "Decide se a conta ativa do slot deve ser trocada (uso medido + política) e mostra o plano; --apply troca.",
    )
    .option("--folder <pasta>", "pasta de trabalho para a política (padrão: a atual)")
    .option(
      "--threshold <percentual>",
      "troca quando a janela de 5 h passar disto (ou estiver bloqueada)",
      String(DEFAULT_SWITCH_THRESHOLD_PERCENT),
    )
    .addOption(
      new Option("--holder <titular>", "quem decide (reserva dele não conta contra ele)").choices(
        RESERVATION_HOLDERS,
      ),
    )
    .option(
      "--measure",
      "mede o uso agora (roda `claude -p /usage` por conta); sem isso usa só cache e arquivos",
    )
    .option("--apply", "executa a troca proposta (exige --live e confirmação no slot real)")
    .option("--recent-window-ms <ms>", "janela (ms) de escrita recente no slot que bloqueia a troca")
    .option("--live", "confirma que é a conta real, com o dono presente (só vale com --apply)")
    .option(
      "--unattended",
      "regra da troca automática sem o dono (auto.json); com --apply só vale se `cca auto enable` foi feito",
    )
    .option("--fresh", "mede de novo ignorando o cache de 5 min (usado pelo hook de limite)")
    .option("--json", "saída estável em JSON")
    .action(async (options: AutoOptions) => {
      if (options.unattended === true) {
        await runUnattended(options);
        return;
      }
      const threshold = Number(options.threshold);
      if (!Number.isFinite(threshold) || threshold <= 0 || threshold > MAX_PERCENT) {
        io.err("o limiar precisa ser um percentual entre 1 e 100");
        setExitCode(2);
        return;
      }
      const { paths, swapper, touchesReal } = runtime.context(
        options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
      );
      const folder = resolve(deps.cwd ?? process.cwd(), options.folder ?? ".");
      const snapshot = await new AccountSource(paths).load();
      const blocked = new Set(
        snapshot.views.filter((view) => !view.runnableNow).map((view) => view.account.id),
      );
      const meter = createDefaultMeter({
        paths,
        clock,
        runner: deps.meterRunner ?? realProcessRunner,
        claudeCommand: deps.claudeCommand ?? "claude",
        timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
        commandApplies: (account) => !blocked.has(account.id),
      });
      const measurable = snapshot.views.filter(isAnthropicMeasurable).map((view) => view.account);
      const readings = await meter.measure(measurable, { live: options.measure === true });
      const { policy } = await new PolicyStore(paths.policyFile).load();
      const decision = decideAuto({
        folder,
        thresholdPercent: threshold,
        views: snapshot.views,
        activeAccountId: snapshot.state.activeAccountId,
        usage: new Map(readings.map((reading) => [reading.accountId, reading.sample])),
        policy,
        reservations: await new ReservationStore(paths.reservationsFile, clock).list(),
        clock,
        userHome: paths.userHome,
        ...(options.holder === undefined ? {} : { holder: options.holder }),
        ...(deps.timeZone === undefined ? {} : { timeZone: deps.timeZone }),
      });
      const wantsApply =
        options.apply === true && decision.action === AutoAction.Swap && decision.to !== null;
      const events = new EventLog(paths.eventsFile);
      await events.append(
        eventOf(clock.now(), EventType.AutoDecision, decision, folder, decision.action, wantsApply),
      );

      const swapTo = decision.action === AutoAction.Swap ? decision.to : null;
      const plan = swapTo === null ? null : await swapper.plan(swapTo);
      if (options.json !== true) {
        io.out(decision.message);
        for (const entry of decision.excluded) io.out(`  fora: ${entry.accountId}. ${entry.reason}`);
        for (const line of plan?.plan ?? []) io.out(`  ${line.step}. ${line.text}`);
        for (const message of plan?.messages ?? []) io.out(message);
        if (swapTo !== null && options.apply !== true) {
          io.out("Nada foi trocado. Para executar, rode de novo com --apply (e --live, com você presente).");
        }
      }
      if (plan !== null && plan.outcome === SwapOutcome.Refused) {
        // O plano recusou (ex.: item sumiu do cofre): não há o que aplicar.
        io.err(plan.messages.join(" "));
        setExitCode(1);
        return;
      }
      let outcome: string | null = null;
      let journalId: string | null = null;
      if (wantsApply && swapTo !== null) {
        if (await runtime.authorize(touchesReal, options, "troca a conta ativa")) {
          const report = await swapper.swap(swapTo);
          outcome = report.outcome;
          journalId = report.journalId;
          if (options.json !== true) runtime.show(report);
          else setExitCode(report.outcome === SwapOutcome.Committed ? 0 : 1);
        } else {
          outcome = NOT_AUTHORIZED;
        }
        await events.append({
          ...eventOf(clock.now(), EventType.AutoSwap, decision, folder, outcome, true),
          journalId,
        });
      }
      if (options.json === true) {
        io.out(
          JSON.stringify(
            {
              version: 1,
              folder,
              decision,
              plan: plan?.plan ?? null,
              applied: wantsApply,
              outcome,
              journalId,
            },
            null,
            JSON_INDENT,
          ),
        );
      }
    });

  const commands = deps.commandRunner ?? realCommandRunner;
  const configStore = (): AutoConfigStore => new AutoConfigStore(runtime.context().paths.autoConfigFile);

  async function runUnattended(options: AutoOptions): Promise<void> {
    const { paths, swapper } = runtime.context(
      options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
    );
    let config: AutoConfig | null;
    try {
      config = await new AutoConfigStore(paths.autoConfigFile).load();
    } catch (error) {
      io.err(error instanceof UserFacingError ? error.message : "não consegui ler o auto.json");
      setExitCode(2);
      return;
    }
    const apply = options.apply === true;
    if (apply && !isUnattendedAllowed(config)) {
      io.err(
        "a troca automática sem o dono não está autorizada (auto.json ausente ou desligado). Para autorizar: cca auto enable. Nada foi feito.",
      );
      setExitCode(2);
      return;
    }
    const stamp = (line: string): void => io.out(`[${clock.now().toISOString()}] ${line}`);
    const result = await runUnattendedCycle({
      paths,
      config: config ?? defaultAutoConfig(),
      swapper,
      clock,
      meterRunner: deps.meterRunner ?? realProcessRunner,
      claudeCommand: deps.claudeCommand ?? "claude",
      timeZone: deps.timeZone ?? DEFAULT_TIME_ZONE,
      commands,
      ...(deps.notifier === undefined ? {} : { notifier: deps.notifier }),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      apply,
      fresh: options.fresh === true,
      log: stamp,
    });
    if (options.json === true) {
      io.out(JSON.stringify({ version: 1, ...result }, null, JSON_INDENT));
    }
    const failedOutcomes: readonly string[] = [SwapOutcome.RolledBack, SwapOutcome.RestoreFailed];
    setExitCode(result.outcome !== null && failedOutcomes.includes(result.outcome) ? 1 : 0);
  }

  // Opções do `auto` valem só antes do subcomando; `enable --threshold` é do subcomando.
  program.enablePositionalOptions();
  auto.enablePositionalOptions();

  const enable = auto
    .command("enable")
    .description("Autoriza a troca automática do slot real sem você presente (grava o auto.json).")
    .option("--threshold <percentual>", "limiar da pior janela (5 h ou semana) para sair da conta ativa")
    .option(
      "--notify-to <numero>",
      "número do WhatsApp que recebe o aviso de cada troca (usa `wa send text`)",
    )
    .option("--authorized-by <texto>", "quem autorizou e onde (registro)");
  const smartSwapOptions = SMART_SWAP_PARAMETERS.map((parameter) => ({
    parameter,
    option: new Option(parameter.flag, parameter.description),
  }));
  for (const { option } of smartSwapOptions) enable.addOption(option);
  enable.action(
    async (
      options: { threshold?: string; notifyTo?: string; authorizedBy?: string } & Record<string, unknown>,
    ) => {
      const store = configStore();
      let current: AutoConfig;
      try {
        current = (await store.load()) ?? defaultAutoConfig();
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui ler o auto.json");
        setExitCode(2);
        return;
      }
      let thresholdPercent = current.thresholdPercent;
      if (options.threshold !== undefined) {
        thresholdPercent = Number(options.threshold);
        if (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > MAX_PERCENT) {
          io.err("o limiar precisa ser um percentual entre 1 e 100");
          setExitCode(2);
          return;
        }
      }
      const smart: Partial<Record<SmartSwapParameter["key"], number>> = {};
      for (const { parameter, option } of smartSwapOptions) {
        const given = options[option.attributeName()];
        if (typeof given !== "string") continue;
        const value = Number(given);
        const flagName = parameter.flag.split(" ")[0] ?? parameter.flag;
        const aboveMax = parameter.max !== null && value > parameter.max;
        if (given.trim() === "" || !Number.isFinite(value) || value < parameter.min || aboveMax) {
          io.err(
            parameter.max === null
              ? `${flagName} precisa ser um número maior ou igual a ${parameter.min}`
              : `${flagName} precisa ser um número entre ${parameter.min} e ${parameter.max}`,
          );
          setExitCode(2);
          return;
        }
        smart[parameter.key] = value;
      }
      const next: AutoConfig = {
        ...current,
        ...smart,
        enabled: true,
        unattended: true,
        authorizedBy: options.authorizedBy ?? current.authorizedBy ?? "dono, pelo cca auto enable",
        authorizedAt: clock.now().toISOString(),
        thresholdPercent,
        notify:
          options.notifyTo === undefined
            ? current.notify
            : { command: ["wa", "send", "text", options.notifyTo, "-"] },
      };
      await store.save(next);
      io.out("Troca automática LIGADA. Para desligar: cca auto disable.");
      io.out(describeConfig(next));
      if (next.notify === null) {
        io.out("Atenção: sem --notify-to, as trocas acontecem sem aviso no WhatsApp.");
      }
      io.out("Falta agendar: cca auto install-schedule");
    },
  );

  auto
    .command("disable")
    .description("Desliga a troca automática (os parâmetros ficam no auto.json).")
    .action(async () => {
      const store = configStore();
      try {
        const current = await store.load();
        if (current === null) {
          io.out("A troca automática já estava desligada (não há auto.json).");
          return;
        }
        await store.save({ ...current, enabled: false, unattended: false });
        io.out("Troca automática DESLIGADA. O agendamento, se existir, segue rodando mas não troca nada.");
        io.out("Para remover o agendamento: cca auto uninstall-schedule");
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui ler o auto.json");
        setExitCode(2);
      }
    });

  auto
    .command("config")
    .description("Mostra a autorização e os parâmetros da troca automática.")
    .option("--json", "saída estável em JSON")
    .action(async (options: { json?: boolean }) => {
      try {
        const current = await configStore().load();
        if (options.json === true) {
          io.out(JSON.stringify(current ?? defaultAutoConfig(), null, JSON_INDENT));
        } else if (current === null) {
          io.out("Troca automática desligada (não há auto.json). Para ligar: cca auto enable.");
        } else {
          io.out(describeConfig(current));
        }
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui ler o auto.json");
        setExitCode(2);
      }
    });

  auto
    .command("simulate")
    .description(
      "Mostra o que a troca automática faria agora, sobre o estado atual, e por quê. Só leitura: não mede, não troca, não grava nada.",
    )
    .option("--json", "saída estável em JSON")
    .action(async (options: { json?: boolean }) => {
      try {
        // Sem runtime.context(): ele monta o trocador e o Keychain, e a simulação não toca em nenhum dos dois.
        const timeZone = deps.timeZone ?? DEFAULT_TIME_ZONE;
        const simulation = await simulateUnattended({
          paths: resolvePaths(deps.env),
          clock,
          commands,
          timeZone,
        });
        if (options.json === true) {
          io.out(JSON.stringify(simulationJson(simulation), null, JSON_INDENT));
        } else {
          for (const line of formatSimulation(simulation, timeZone)) io.out(line);
        }
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui simular");
        setExitCode(2);
      }
    });

  function scheduleContext(): ScheduleContext {
    const { paths } = runtime.context();
    const env = deps.env ?? process.env;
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
      plistFile: deps.launchAgentFile ?? paths.launchAgentFile,
      nodePath: deps.nodePath ?? stableNodePath(process.execPath),
      mainScript:
        deps.mainScript ??
        resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist", "cli", "main.js"),
      logFile: paths.autoLogFile,
      uid,
      extraEnv,
      resolveExecutable: deps.resolveExecutable ?? executableFinder(searchPathOf(env)),
      fileExists: deps.fileExists ?? fileExistsAt,
    };
  }

  auto
    .command("install-schedule")
    .description("Agenda a troca automática no launchd (a cada --every segundos) e carrega o agendamento.")
    .option("--every <segundos>", "intervalo entre execuções", String(DEFAULT_INTERVAL_SECONDS))
    .action(async (options: { every: string }) => {
      const seconds = Number(options.every);
      if (!Number.isInteger(seconds) || seconds < MIN_INTERVAL_SECONDS) {
        io.err(`o intervalo precisa ser um número inteiro de segundos, no mínimo ${MIN_INTERVAL_SECONDS}`);
        setExitCode(2);
        return;
      }
      try {
        const config = await configStore().load();
        const result = await installSchedule(scheduleContext(), {
          intervalSeconds: seconds,
          notifyProgram: config?.notify?.command[0] ?? null,
          claudeProgram: deps.claudeCommand ?? "claude",
        });
        for (const message of result.messages) (result.ok ? io.out : io.err)(message);
        if (!isUnattendedAllowed(config)) {
          io.out(
            "Atenção: a troca automática ainda não está ligada; o agendamento não troca nada até: cca auto enable",
          );
        }
        setExitCode(result.ok ? 0 : 1);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui agendar");
        setExitCode(1);
      }
    });

  auto
    .command("uninstall-schedule")
    .description("Descarrega e remove o agendamento da troca automática.")
    .action(async () => {
      try {
        const result = await uninstallSchedule(scheduleContext());
        for (const message of result.messages) io.out(message);
      } catch (error) {
        io.err(error instanceof UserFacingError ? error.message : "não consegui desagendar");
        setExitCode(1);
      }
    });
}

function describeConfig(config: AutoConfig): string {
  const lines = [
    `Ligada: ${config.enabled && config.unattended ? "sim" : "não"} (enabled=${config.enabled}, unattended=${config.unattended})`,
    `Autorizada por: ${config.authorizedBy ?? "-"}${config.authorizedAt === null ? "" : ` em ${config.authorizedAt}`}`,
    `Limiar da pior janela (5 h ou semana): ${config.thresholdPercent}% (padrão ${DEFAULT_THRESHOLD_PERCENT}%)`,
    `Intervalo mínimo entre trocas: ${config.minMinutesBetweenSwaps} min (sem efeito com a ativa bloqueada)`,
    `Classe preferida: ${config.preferClass}; volta para ela com folga de ${config.returnMarginPercent}% abaixo do limiar`,
    `Aviso: ${config.notify === null ? "nenhum" : config.notify.command.join(" ")}`,
    `Reset perto: janela de 5 h em até ${config.nearResetFiveHourMinutes} min (padrão ${DEFAULT_NEAR_RESET_FIVE_HOUR_MINUTES}) ou semana em até ${config.nearResetWeekHours} h (padrão ${DEFAULT_NEAR_RESET_WEEK_HOURS}); a ativa segue até ${config.nearResetCeilingPercent}% (padrão ${DEFAULT_NEAR_RESET_CEILING_PERCENT}%)`,
    `Folga mínima de uma conta destino: ${config.minCandidateSlackPercent}% (padrão ${DEFAULT_MIN_CANDIDATE_SLACK_PERCENT}%)`,
    `Projeção de consumo: horizonte de ${config.projectionHorizonMinutes} min (padrão ${DEFAULT_PROJECTION_HORIZON_MINUTES}), histórico de ${config.projectionLookbackMinutes} min (padrão ${DEFAULT_PROJECTION_LOOKBACK_MINUTES})`,
    `Colheita: semana de outra conta resetando em até ${config.harvestWeekHours} h (padrão ${DEFAULT_HARVEST_WEEK_HOURS}) com sobra de pelo menos ${config.harvestMinSlackPercent}% (padrão ${DEFAULT_HARVEST_MIN_SLACK_PERCENT}%)`,
  ];
  return lines.join("\n");
}

function eventOf(
  at: Date,
  type: CcaEvent["type"],
  decision: AutoDecision,
  folder: string,
  action: string,
  applied: boolean,
): CcaEvent {
  return {
    version: 1,
    at: at.toISOString(),
    type,
    action,
    reason: decision.reason,
    from: decision.from,
    to: decision.to,
    folder,
    thresholdPercent: decision.thresholdPercent,
    fiveHourPercent: decision.fiveHourPercent,
    blocked: decision.blocked,
    applied,
    message: decision.message,
  };
}

/**
 * O `process.execPath` do Homebrew aponta para a pasta da versão (Cellar/node/<versão>), que some na próxima
 * atualização. Se o atalho estável do Homebrew leva ao mesmo binário, grava o atalho no agendamento.
 */
export function stableNodePath(execPath: string): string {
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    try {
      if (realpathSync(candidate) === realpathSync(execPath)) {
        return candidate;
      }
    } catch {
      // atalho inexistente: tenta o próximo
    }
  }
  return execPath;
}
