import { resolve } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, AccountRecord, Choice, ClockPort } from "../core/types.js";
import type { LaunchUrgency } from "../launcher/constants.js";
import { LauncherError } from "../launcher/errors.js";
import type { AccountChooser, AccountDirectory } from "../launcher/ports.js";
import type { UsageMeter } from "../meter/usage-meter.js";
import { chooseAccount, type Urgency } from "../policy/choose.js";
import { PolicyStore } from "../policy/policy-store.js";
import { ReservationHolder, ReservationStore } from "../registry/reservations.js";
import type { AccountSource } from "./account-source.js";

export interface ChoiceServiceDeps {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly source: AccountSource;
  readonly meter: UsageMeter;
  readonly timeZone: string;
}

export interface ChoiceRequest {
  readonly folder: string;
  readonly urgency: Urgency;
  readonly holder?: string;
  /** Mede agora (roda `claude -p /usage` por conta). Sem isso só usa cache e arquivos. */
  readonly live: boolean;
}

export interface ChoiceOutcome {
  readonly choice: Choice;
  /** true = não há policy.json; vale a proposta padrão. */
  readonly policyIsProposal: boolean;
}

/**
 * Escolha de conta com tudo da onda 1 ligado: registro + estado do cofre (quem está no slot), medidor em cache,
 * política de pastas e reservas. Só considera contas que dá para abrir agora sem trocar o slot; as que dependem
 * da troca saem da fila com o motivo (e o comando `cca swap` que resolve).
 */
export class ChoiceService {
  private readonly policies: PolicyStore;
  private readonly reservations: ReservationStore;

  constructor(private readonly deps: ChoiceServiceDeps) {
    this.policies = new PolicyStore(deps.paths.policyFile);
    this.reservations = new ReservationStore(deps.paths.reservationsFile, deps.clock);
  }

  async choose(request: ChoiceRequest): Promise<ChoiceOutcome> {
    const { views } = await this.deps.source.load();
    const runnable = views.filter((view) => view.runnableNow).map((view) => view.account);
    const notRunnable = views.filter((view) => !view.runnableNow);
    const { policy, isProposal } = await this.policies.load();
    const readings = await this.deps.meter.measure(runnable, { live: request.live });
    const base = chooseAccount({
      folder: resolve(request.folder),
      urgency: request.urgency,
      ...(request.holder ? { holder: request.holder } : {}),
      accounts: runnable,
      usage: new Map(readings.map((reading) => [reading.accountId, reading.sample])),
      policy,
      reservations: await this.reservations.list(),
      now: this.deps.clock.now(),
      userHome: this.deps.paths.userHome,
      timeZone: this.deps.timeZone,
    });
    const excluded = [
      ...base.excluded,
      ...notRunnable.map((view) => ({
        accountId: view.account.id,
        reason: view.blockedReason ?? "Não dá para abrir agora.",
      })),
    ];
    return { choice: { ...base, excluded }, policyIsProposal: isProposal };
  }
}

/** Escolhedor do launcher (`cca run --auto`): usa o `ChoiceService`. */
export class RegistryAccountChooser implements AccountChooser {
  constructor(
    private readonly service: ChoiceService,
    /** `cca run --auto` mede ao vivo (com o TTL do cache) para não decidir às cegas. */
    private readonly live: boolean,
  ) {}

  async choose(folder: string, urgency: LaunchUrgency): Promise<Choice> {
    const outcome = await this.service.choose({
      folder,
      urgency,
      holder: ReservationHolder.Launcher,
      live: this.live,
    });
    return outcome.choice;
  }
}

/**
 * Diretório de contas do launcher: lê o registro com `vaulted` derivado do cofre e recusa a conta que não dá para
 * abrir agora (guardada no cofre, ou sem pasta com o slot ocupado por outra), com a instrução da troca.
 * Substitui a leitura provisória `FileAccountDirectory` como ligação padrão; a classe antiga continua exportada.
 */
export class IntegratedAccountDirectory implements AccountDirectory {
  constructor(private readonly source: AccountSource) {}

  async get(id: AccountId): Promise<AccountRecord | undefined> {
    const { views } = await this.source.load();
    const view = views.find((candidate) => candidate.account.id === id);
    if (view === undefined) return undefined;
    if (!view.runnableNow) {
      throw new LauncherError(`Conta "${id}": ${view.blockedReason ?? "não dá para abrir agora."}`);
    }
    return view.account;
  }
}
