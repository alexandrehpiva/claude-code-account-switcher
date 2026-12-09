import { join } from "node:path";
import { z } from "zod";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, Reservation, UsageSample } from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import type { AccountView } from "../integration/slot-model.js";
import { isAnthropicMeasurable } from "../integration/slot-model.js";
import { formatInstantPt } from "../meter/time.js";
import { UsageCache } from "../meter/usage-cache.js";
import { PolicyStore } from "../policy/policy-store.js";
import { readJsonIfExists } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { type AutoConfig, AutoConfigStore, defaultAutoConfig } from "./auto-config.js";
import { AutoStateStore } from "./auto-state.js";
import type { CommandRunner } from "./command-runner.js";
import { labelOf } from "./messages.js";
import { discoverOpenFolders } from "./open-folders.js";
import {
  DestinationTier,
  decideUnattended,
  type ExitPlan,
  type UnattendedDecision,
  WorstWindow,
} from "./unattended-decision.js";
import { lastSwapOf } from "./unattended-run.js";
import { UsageHistoryStore } from "./usage-history.js";

/** O cache de uso é lido sem prazo: a simulação mostra o que o job mediu por último, com a idade. */
const ANY_AGE_MS = Number.MAX_SAFE_INTEGER;
const USAGE_CACHE_FILE = "usage-cache.json";
const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const UNKNOWN = "desconhecido";

export interface SimulationContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  /** `ps`/`lsof`, só leitura. */
  readonly commands: CommandRunner;
  readonly timeZone: string;
}

/** Idade da última medição de uma conta (a que a decisão usou). */
export interface MeasurementAge {
  readonly accountId: AccountId;
  readonly measuredAt: string | null;
  readonly ageMinutes: number | null;
}

export interface Simulation {
  readonly version: 1;
  /** Sempre verdadeiro: nada foi trocado, medido nem gravado. */
  readonly simulated: true;
  readonly at: string;
  /** false = não há auto.json; valeram os parâmetros padrão. */
  readonly configFound: boolean;
  readonly decision: UnattendedDecision;
  readonly measurements: readonly MeasurementAge[];
  readonly views: readonly AccountView[];
}

const reservationsFileSchema = z.strictObject({
  version: z.literal(1),
  reservations: z.array(
    z.strictObject({
      accountId: z.string().min(1),
      holder: z.string().min(1),
      reason: z.string(),
      expiresAt: z.iso.datetime({ offset: true }),
    }),
  ),
});

/**
 * Reservas vigentes, só leitura. `ReservationStore.list` tiraria as vencidas do arquivo (e cria trava), então a
 * simulação lê o arquivo sozinha e só descarta as vencidas na memória.
 */
async function readReservations(file: string, now: Date): Promise<Reservation[]> {
  let raw: unknown;
  try {
    raw = await readJsonIfExists(file);
  } catch {
    throw new UserFacingError("O reservations.json não é um JSON válido. Não mexi nele.");
  }
  if (raw === undefined) return [];
  const parsed = reservationsFileSchema.safeParse(raw);
  if (!parsed.success)
    throw new UserFacingError("O reservations.json tem formato inesperado. Não mexi nele.");
  return parsed.data.reservations.filter((entry) => Date.parse(entry.expiresAt) > now.getTime());
}

/**
 * Roda `decideUnattended` sobre o estado atual em disco e devolve o que ele faria agora. Só leitura: não mede
 * (nem chama `claude`), não sincroniza com o slot, não grava evento, histórico, estado nem cache.
 */
export async function simulateUnattended(context: SimulationContext): Promise<Simulation> {
  const { paths, clock, commands, timeZone } = context;
  const now = clock.now();
  const stored = await new AutoConfigStore(paths.autoConfigFile).load();
  const config: AutoConfig = stored ?? defaultAutoConfig();
  const snapshot = await new AccountSource(paths).load();
  const usage = new Map<AccountId, UsageSample>(
    await new UsageCache(join(paths.home, USAGE_CACHE_FILE), clock, ANY_AGE_MS).fresh(),
  );
  const open = await discoverOpenFolders(commands);
  const { policy } = await new PolicyStore(paths.policyFile).load();
  const state = await new AutoStateStore(paths.autoStateFile).load();
  const decision = decideUnattended({
    config,
    views: snapshot.views,
    activeAccountId: snapshot.state.activeAccountId,
    usage,
    policy,
    reservations: await readReservations(paths.reservationsFile, now),
    now,
    userHome: paths.userHome,
    folders: open.folders,
    foldersUnknown: open.unknown,
    lastSwapAt: lastSwapOf(state.lastSwapAt, snapshot.state.lastSwap?.finishedAt ?? null),
    timeZone,
    history: await new UsageHistoryStore(paths.usageHistoryFile).load(),
    harvest: state.harvest,
  });
  const measurements = snapshot.views.filter(isAnthropicMeasurable).map((view): MeasurementAge => {
    const sample = usage.get(view.account.id);
    return {
      accountId: view.account.id,
      measuredAt: sample?.measuredAt ?? null,
      ageMinutes:
        sample === undefined
          ? null
          : Math.max(0, Math.round((now.getTime() - Date.parse(sample.measuredAt)) / MS_PER_MINUTE)),
    };
  });
  return {
    version: 1,
    simulated: true,
    at: now.toISOString(),
    configFound: stored !== null,
    decision,
    measurements,
    views: snapshot.views,
  };
}

/** Saída estável em JSON: sem as views (que carregam o registro das contas); só decisão e idade das medições. */
export function simulationJson(simulation: Simulation): object {
  return {
    version: simulation.version,
    simulated: simulation.simulated,
    at: simulation.at,
    configFound: simulation.configFound,
    decision: simulation.decision,
    measurements: simulation.measurements,
  };
}

const WINDOW_LABEL: Record<WorstWindow, string> = {
  [WorstWindow.Blocked]: "bloqueada por limite de uso",
  [WorstWindow.FiveHour]: "janela de 5 h",
  [WorstWindow.Week]: "semana",
};

const TIER_LABEL: Record<DestinationTier, string> = {
  [DestinationTier.Harvest]: "colheita (sobra da semana que reseta logo)",
  [DestinationTier.BelowThreshold]: "abaixo do limiar",
  [DestinationTier.AboveThreshold]: "acima do limiar",
};

function accountText(views: readonly AccountView[], accountId: AccountId): string {
  const label = labelOf(views, accountId);
  return label === accountId ? accountId : `${label} (${accountId})`;
}

function planLines(plan: ExitPlan, timeZone: string): string[] {
  const reset = plan.resetAt === null ? UNKNOWN : formatInstantPt(plan.resetAt, timeZone);
  const projection =
    plan.projectedPercent === null
      ? "sem histórico para projetar"
      : `${Math.round(plan.projectedPercent)}% no horizonte`;
  return [
    `Plano de saída: a janela que prende a ativa é ${WINDOW_LABEL[plan.limitingWindow]}; reseta em ${reset} (${plan.nearReset ? "perto" : "longe"}).`,
    `  Sai em ${Math.round(plan.exitAtPercent)}%. Projeção: ${projection}.`,
  ];
}

function ageText(age: MeasurementAge): string {
  if (age.ageMinutes === null) return "sem medição";
  if (age.ageMinutes < MINUTES_PER_HOUR) return `${age.ageMinutes} min`;
  return `${Math.floor(age.ageMinutes / MINUTES_PER_HOUR)} h ${age.ageMinutes % MINUTES_PER_HOUR} min`;
}

/** Texto para o dono: ação e motivo, frase, plano, ranking, excluídas e idade das medições. */
export function formatSimulation(simulation: Simulation, timeZone: string): string[] {
  const { decision, views } = simulation;
  const lines = [
    "Simulação: nada foi trocado.",
    simulation.configFound ? "Parâmetros: os do auto.json." : "Parâmetros: os padrão (não há auto.json).",
    `Ação: ${decision.action}. Motivo: ${decision.reason}.`,
    decision.message,
  ];
  if (decision.plan !== null) lines.push(...planLines(decision.plan, timeZone));
  if (decision.ranking.length === 0) {
    lines.push("Ranking de destinos: nenhuma candidata avaliada.");
  } else {
    lines.push("Ranking de destinos (na ordem de preferência):");
    for (const [index, entry] of decision.ranking.entries()) {
      const expires =
        entry.slackExpiresAt === null ? UNKNOWN : formatInstantPt(entry.slackExpiresAt, timeZone);
      lines.push(
        `  ${index + 1}. ${accountText(views, entry.accountId)} [${entry.class}]: ${TIER_LABEL[entry.tier]}; pior janela ${WINDOW_LABEL[entry.worst.window]} ${Math.round(entry.worst.percent)}%; folga ${Math.round(entry.slackPercent)}%; expira em ${expires}.`,
      );
    }
  }
  for (const entry of decision.excluded) {
    lines.push(`Fora: ${accountText(views, entry.accountId)}. ${entry.reason}`);
  }
  lines.push(
    `Idade das medições: ${simulation.measurements.map((age) => `${accountText(views, age.accountId)} ${ageText(age)}`).join("; ") || "nenhuma conta medível"}.`,
  );
  return lines;
}
