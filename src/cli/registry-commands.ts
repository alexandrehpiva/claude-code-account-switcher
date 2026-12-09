import { resolve } from "node:path";
import { type Command, Option } from "commander";
import { type CcaPaths, resolvePaths } from "../core/paths.js";
import {
  type AccountClass,
  type AccountId,
  type AccountRecord,
  type ClockPort,
  systemClock,
} from "../core/types.js";
import { AccountSource } from "../integration/account-source.js";
import { ChoiceService } from "../integration/choice-service.js";
import {
  type AccountView,
  isAnthropicMeasurable,
  SlotRole,
  summarizeSlot,
} from "../integration/slot-model.js";
import { createDefaultMeter } from "../meter/default-meter.js";
import { realProcessRunner } from "../meter/process-runner.js";
import { DEFAULT_TIME_ZONE, formatInstantPt } from "../meter/time.js";
import type { UsageMeter } from "../meter/usage-meter.js";
import type { ProcessRunner } from "../meter/usage-source.js";
import { URGENCIES, Urgency } from "../policy/choose.js";
import { checkFolderPolicy } from "../policy/policy-engine.js";
import { PolicyStore } from "../policy/policy-store.js";
import { PROPOSED_POLICY } from "../policy/schema.js";
import {
  type Candidate,
  candidatesFromAssistantConfig,
  type DiscoveryEntry,
  DiscoveryStatus,
  discoverAccounts,
  mergeDiscovered,
} from "../registry/discover.js";
import { RESERVATION_HOLDERS, ReservationHolder, ReservationStore } from "../registry/reservations.js";
import type { RegistryFile } from "../registry/schema.js";
import { buildStatusReport, renderStatusHuman } from "../registry/status-report.js";
import { RegistryStore } from "../registry/store.js";
import { UserFacingError } from "../registry/user-error.js";

const DEFAULT_RESERVATION_MINUTES = 30;
const MS_PER_MINUTE = 60_000;
const JSON_INDENT = 2;
const UNEXPECTED_ERROR = "Algo inesperado aconteceu. Nenhum arquivo foi alterado além do que foi dito acima.";

/** Dependências da CLI de leitura. O padrão usa o sistema real; os testes injetam pastas temporárias e fakes. */
export interface RegistryCliContext {
  readonly paths: CcaPaths;
  readonly clock: ClockPort;
  readonly runner: ProcessRunner;
  readonly write: (text: string) => void;
  /** Binário do Claude Code usado só por `status --live`. */
  readonly claudeCommand: string;
  readonly timeZone: string;
  /** Pasta `limit-guard` da statusline; padrão `<userHome>/.claude/limit-guard`. */
  readonly limitGuardDir?: string;
}

export function defaultRegistryContext(): RegistryCliContext {
  return {
    paths: resolvePaths(),
    clock: systemClock,
    runner: realProcessRunner,
    write: (text) => {
      process.stdout.write(`${text}\n`);
    },
    claudeCommand: "claude",
    timeZone: DEFAULT_TIME_ZONE,
  };
}

/** Comandos do registro, medidor e política: status, discover, accounts, choose, reserve, release, policy. */
export function registerRegistryCommands(
  program: Command,
  context: RegistryCliContext = defaultRegistryContext(),
): void {
  const app = new RegistryApp(context);

  program
    .command("status")
    .description("Mostra o uso e a folga de cada conta registrada.")
    .option("--json", "saída estável em JSON")
    .option("--live", "mede agora rodando `claude -p /usage` por conta (sem isso só usa cache e arquivos)")
    .action((options: { json?: boolean; live?: boolean }) =>
      guard(program, () => app.status(options.json === true, options.live === true)),
    );

  program
    .command("discover")
    .description("Lê a identidade das pastas de contas (só a chave oauthAccount) e mostra o que achou.")
    .option("--folder <dir...>", "pasta de conta a examinar (pode repetir)")
    .option("--default-slot", "inclui a conta do slot padrão (~/.claude.json)")
    .option("--wa-config <arquivo>", "config do assistente (lê assistant.backends; só leitura)")
    .option("--save", "grava as contas encontradas no registro (accounts.json)")
    .option("--json", "saída estável em JSON")
    .action((options: DiscoverOptions) => guard(program, () => app.discover(options)));

  const accounts = program.command("accounts").description("Contas do registro.");
  accounts
    .command("list")
    .description("Lista as contas registradas.")
    .option("--json", "saída estável em JSON")
    .action((options: { json?: boolean }) => guard(program, () => app.listAccounts(options.json === true)));

  accounts
    .command("set-class")
    .description("Define a classe de uma conta (trabalho ou pessoal), que a política de pastas usa.")
    .argument("<conta>", "id da conta")
    .argument("<classe>", "work (trabalho) ou personal (pessoal)")
    .action((accountId: string, accountClass: string) =>
      guard(program, () => app.setClass(accountId, accountClass)),
    );

  program
    .command("choose")
    .description("Escolhe a conta para uma pasta de trabalho e explica as exclusões.")
    .argument("<pasta>", "pasta de trabalho")
    .addOption(
      new Option("--urgency <urgencia>", "urgência do pedido").choices(URGENCIES).default(Urgency.Background),
    )
    .option("--holder <titular>", "quem pede (uma reserva dele não conta contra ele)")
    .option("--live", "mede agora antes de escolher")
    .option("--json", "saída estável em JSON")
    .action((folder: string, options: ChooseOptions) => guard(program, () => app.choose(folder, options)));

  program
    .command("reserve")
    .description("Reserva uma conta por um tempo, para outro processo não tirar de você.")
    .argument("<conta>", "id da conta")
    .addOption(
      new Option("--holder <titular>", "quem reserva")
        .choices(RESERVATION_HOLDERS)
        .default(ReservationHolder.OwnerSession),
    )
    .option("--reason <motivo>", "motivo da reserva", "")
    .option("--minutes <n>", "duração em minutos", String(DEFAULT_RESERVATION_MINUTES))
    .action((accountId: string, options: ReserveOptions) =>
      guard(program, () => app.reserve(accountId, options)),
    );

  program
    .command("release")
    .description("Libera a reserva de uma conta.")
    .argument("<conta>", "id da conta")
    .addOption(
      new Option("--holder <titular>", "só libera se a reserva for deste titular").choices(
        RESERVATION_HOLDERS,
      ),
    )
    .action((accountId: string, options: { holder?: string }) =>
      guard(program, () => app.release(accountId, options.holder)),
    );

  const policy = program
    .command("policy")
    .description("Política de pastas: quais contas podem usar quais pastas.");
  policy
    .command("show")
    .description("Mostra a política em vigor.")
    .option("--json", "saída estável em JSON")
    .action((options: { json?: boolean }) => guard(program, () => app.showPolicy(options.json === true)));
  policy
    .command("init")
    .description("Grava o policy.json com a proposta padrão (recusa sobrescrever sem --force).")
    .option("--force", "sobrescreve um policy.json que já existe")
    .action((options: { force?: boolean }) => guard(program, () => app.initPolicy(options.force === true)));
  policy
    .command("check")
    .description("Diz se uma conta pode ser usada em uma pasta.")
    .argument("<pasta>", "pasta de trabalho")
    .argument("<conta>", "id da conta")
    .option("--json", "saída estável em JSON")
    .action((folder: string, accountId: string, options: { json?: boolean }) =>
      guard(program, () => app.checkPolicy(folder, accountId, options.json === true)),
    );
}

interface DiscoverOptions {
  folder?: string[];
  defaultSlot?: boolean;
  waConfig?: string;
  save?: boolean;
  json?: boolean;
}
interface ChooseOptions {
  urgency: Urgency;
  holder?: string;
  live?: boolean;
  json?: boolean;
}
interface ReserveOptions {
  holder: string;
  reason: string;
  minutes: string;
}

/** Erros do tipo "dono" viram mensagem curta e saída 1; qualquer outro erro nunca vaza texto interno. */
async function guard(program: Command, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    program.error(error instanceof UserFacingError ? error.message : UNEXPECTED_ERROR, { exitCode: 1 });
  }
}

class RegistryApp {
  private readonly registry: RegistryStore;
  private readonly reservations: ReservationStore;
  private readonly policies: PolicyStore;
  private readonly source: AccountSource;

  constructor(private readonly context: RegistryCliContext) {
    this.registry = new RegistryStore(context.paths.registryFile);
    this.source = new AccountSource(context.paths);
    this.reservations = new ReservationStore(context.paths.reservationsFile, context.clock);
    this.policies = new PolicyStore(context.paths.policyFile);
  }

  async status(json: boolean, live: boolean): Promise<void> {
    const { clock } = this.context;
    const { registry: file, state, views } = await this.source.load();
    // Conta de registro velho (sem pasta, slot ocupado por outra) não é medida: o `claude` mediria a conta do slot.
    const measurable = views.filter(isAnthropicMeasurable).map((view) => view.account);
    const readings = await this.meter(views).measure(measurable, { live });
    const report = buildStatusReport({
      accounts: views.map((view) => view.account),
      readings,
      reservations: await this.reservations.list(),
      now: clock.now(),
      live,
      views,
      slot: summarizeSlot(views, file.accounts, state),
    });
    this.context.write(json ? toJson(report) : renderStatusHuman(report, this.context.timeZone));
  }

  async discover(options: DiscoverOptions): Promise<void> {
    const candidates = await this.candidatesFrom(options);
    const entries = await discoverAccounts(candidates, { userHome: this.context.paths.userHome });
    const snapshot = await this.source.load();
    const coveredBy = (entry: DiscoveryEntry): AccountId | null => {
      // Slot padrão cuja conta já é a ativa do cofre com outro id: não cria nem atualiza o "padrão" (slot dinâmico).
      const active = snapshot.registry.accounts.find(
        (account) => account.id === snapshot.state.activeAccountId,
      );
      const found = entry.account;
      return entry.candidate.configDir === null &&
        active !== undefined &&
        found?.accountHash !== null &&
        found?.accountHash === active.accountHash &&
        found.id !== active.id
        ? active.id
        : null;
    };
    let saved: RegistryFile | null = null;
    let added: readonly string[] = [];
    let updated: readonly string[] = [];
    if (options.save === true) {
      const current = await this.registry.load();
      const merged = mergeDiscovered(
        current.accounts,
        entries.filter((entry) => coveredBy(entry) === null),
      );
      added = merged.added;
      updated = merged.updated;
      if (merged.added.length > 0 || merged.updated.length > 0)
        saved = await this.registry.save(merged.accounts);
    }
    if (options.json === true) {
      this.context.write(
        toJson({
          version: 1,
          saved: saved !== null,
          added,
          updated,
          entries: entries.map((entry) => ({
            folder: entry.candidate.configDir,
            status: entry.status,
            account: entry.account ?? null,
          })),
        }),
      );
      return;
    }
    const covered = entries.flatMap((entry) => {
      const id = coveredBy(entry);
      return id === null ? [] : [id];
    });
    const notes = covered.map(
      (id) =>
        `O slot padrão tem hoje a conta ${id}, que já está no registro; o slot não vira conta separada.`,
    );
    this.context.write(
      [renderDiscovery(entries, options.save === true, added, updated), ...notes].join("\n"),
    );
  }

  async listAccounts(json: boolean): Promise<void> {
    const { registry: file, views } = await this.source.load();
    const accounts = views.map((view) => view.account);
    if (json) {
      this.context.write(toJson({ version: 1, accounts, duplicateGroups: file.duplicateGroups ?? [] }));
      return;
    }
    if (file.accounts.length === 0) {
      this.context.write(
        "Nenhuma conta registrada ainda. Rode `cca discover --save` para registrar as contas.",
      );
      return;
    }
    const lines = views.map(({ account, role, inSlot }) => {
      const where =
        role === SlotRole.Parked
          ? "guardada no cofre"
          : inSlot
            ? "ativa no slot padrão"
            : (account.configDir ?? "slot padrão");
      const parts = [
        account.id,
        account.orgName,
        account.class === "work" ? "trabalho" : "pessoal",
        account.emailMasked,
        where,
        account.accountHash === null ? "sem login" : `conta real ${account.accountHash}`,
      ].filter((part): part is string => part !== null);
      return parts.join(" · ");
    });
    for (const group of file.duplicateGroups ?? []) {
      lines.push(
        "",
        `Atenção: ${group.accountIds.join(", ")} são a mesma conta real (${group.accountHash}).`,
      );
    }
    this.context.write(lines.join("\n"));
  }

  async choose(folder: string, options: ChooseOptions): Promise<void> {
    const service = new ChoiceService({
      paths: this.context.paths,
      clock: this.context.clock,
      source: this.source,
      meter: this.meter(),
      timeZone: this.context.timeZone,
    });
    const { choice, policyIsProposal: isProposal } = await service.choose({
      folder,
      urgency: options.urgency,
      ...(options.holder ? { holder: options.holder } : {}),
      live: options.live === true,
    });
    if (options.json === true) {
      this.context.write(toJson({ version: 1, policyIsProposal: isProposal, ...choice }));
      return;
    }
    const lines: string[] = [
      choice.accountId === null
        ? "Nenhuma conta serve para esta pasta agora."
        : `Conta escolhida: ${choice.accountId}.`,
    ];
    for (const [index, entry] of choice.ranking.entries()) {
      lines.push(`${index + 1}. ${entry.accountId}: ${entry.notes.join(" ")}`);
    }
    for (const entry of choice.excluded) lines.push(`Fora: ${entry.accountId}. ${entry.reason}`);
    if (isProposal)
      lines.push(
        "Obs.: ainda vale a política proposta; você não confirmou nenhuma (policy.json não existe).",
      );
    this.context.write(lines.join("\n"));
  }

  async setClass(accountId: AccountId, accountClass: string): Promise<void> {
    if (accountClass !== "work" && accountClass !== "personal") {
      throw new UserFacingError('A classe precisa ser "work" (trabalho) ou "personal" (pessoal).');
    }
    const next: AccountClass = accountClass;
    const current = await this.registry.load();
    const found = current.accounts.find((account) => account.id === accountId);
    if (found === undefined) {
      throw new UserFacingError(
        `Não conheço a conta "${accountId}". Veja as contas com \`cca accounts list\`.`,
      );
    }
    if (found.class === next) {
      this.context.write(`A conta ${accountId} já é de classe ${next}; nada mudou.`);
      return;
    }
    // Grava os registros como estão no arquivo (sem o `vaulted` derivado): só a classe muda.
    await this.registry.save(
      current.accounts.map((account) => (account.id === accountId ? { ...account, class: next } : account)),
    );
    this.context.write(`Conta ${accountId} agora é de classe ${next === "work" ? "trabalho" : "pessoal"}.`);
  }

  async initPolicy(force: boolean): Promise<void> {
    const written = await this.policies.init(PROPOSED_POLICY, force);
    if (!written) {
      throw new UserFacingError(
        "O policy.json já existe; não sobrescrevi. Use `cca policy init --force` se quiser trocar pela proposta padrão.",
      );
    }
    this.context.write(
      `Política gravada em ${this.context.paths.policyFile} (proposta padrão: pastas de trabalho só aceitam contas de trabalho). Edite o arquivo para ajustar.`,
    );
  }

  async reserve(accountId: AccountId, options: ReserveOptions): Promise<void> {
    await this.requireAccount(accountId);
    const minutes = Number(options.minutes);
    if (!Number.isInteger(minutes) || minutes <= 0) {
      throw new UserFacingError("A duração precisa ser um número inteiro de minutos maior que zero.");
    }
    const reservation = await this.reservations.reserve({
      accountId,
      holder: options.holder,
      reason: options.reason,
      ttlMs: minutes * MS_PER_MINUTE,
    });
    this.context.write(
      `Conta ${accountId} reservada por ${reservation.holder} até ${formatInstantPt(reservation.expiresAt, this.context.timeZone)}.`,
    );
  }

  async release(accountId: AccountId, holder: string | undefined): Promise<void> {
    const released = await this.reservations.release(accountId, holder);
    this.context.write(
      released
        ? `Reserva da conta ${accountId} liberada.`
        : `A conta ${accountId} não tinha reserva vigente.`,
    );
  }

  async showPolicy(json: boolean): Promise<void> {
    const { policy, isProposal } = await this.policies.load();
    if (json) {
      this.context.write(toJson({ ...policy, isProposal }));
      return;
    }
    const lines = [
      isProposal
        ? "Política PROPOSTA (você ainda não confirmou; não existe policy.json):"
        : "Política em vigor (policy.json):",
    ];
    for (const rule of policy.folderRules) {
      lines.push(`- ${rule.glob}: ${describeAllowed(rule.allowed)}${rule.note ? ` (${rule.note})` : ""}`);
    }
    lines.push(`- demais pastas: ${describeAllowed(policy.defaultAllowed)}`);
    this.context.write(lines.join("\n"));
  }

  async checkPolicy(folder: string, accountId: AccountId, json: boolean): Promise<void> {
    const account = await this.requireAccount(accountId);
    const { policy } = await this.policies.load();
    const verdict = checkFolderPolicy(policy, folder, account, this.context.paths.userHome);
    this.context.write(
      json ? toJson({ version: 1, folder: resolve(folder), accountId, ...verdict }) : verdict.reason,
    );
  }

  private meter(views?: readonly AccountView[]): UsageMeter {
    const { paths, clock, runner } = this.context;
    // O `claude -p /usage` de uma conta guardada no cofre mediria o slot padrão (outra conta): só vale se abre agora.
    const blocked = new Set(views?.filter((view) => !view.runnableNow).map((view) => view.account.id));
    return createDefaultMeter({
      paths,
      clock,
      runner,
      claudeCommand: this.context.claudeCommand,
      timeZone: this.context.timeZone,
      ...(this.context.limitGuardDir === undefined ? {} : { limitGuardDir: this.context.limitGuardDir }),
      commandApplies: (account) => !blocked.has(account.id),
    });
  }

  private async candidatesFrom(options: DiscoverOptions): Promise<Candidate[]> {
    const candidates: Candidate[] = [];
    if (options.defaultSlot === true) candidates.push({ configDir: null });
    for (const folder of options.folder ?? []) candidates.push({ configDir: resolve(folder) });
    if (options.waConfig !== undefined) {
      candidates.push(...(await candidatesFromAssistantConfig(resolve(options.waConfig))));
    }
    return candidates.length > 0 ? dedupeByFolder(candidates) : [{ configDir: null }];
  }

  private async requireAccount(accountId: AccountId): Promise<AccountRecord> {
    const file = await this.registry.load();
    const account = file.accounts.find((candidate) => candidate.id === accountId);
    if (account === undefined) {
      throw new UserFacingError(
        `Não conheço a conta "${accountId}". Veja as contas com \`cca accounts list\`.`,
      );
    }
    return account;
  }
}

function dedupeByFolder(candidates: readonly Candidate[]): Candidate[] {
  const seen = new Set<string | null>();
  return candidates.filter((candidate) => {
    const key = candidate.configDir === null ? null : resolve(candidate.configDir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function renderDiscovery(
  entries: readonly DiscoveryEntry[],
  saveRequested: boolean,
  added: readonly string[],
  updated: readonly string[],
): string {
  const lines: string[] = [];
  for (const entry of entries) {
    const where = entry.candidate.configDir ?? "slot padrão";
    if (entry.account) {
      const account = entry.account;
      const parts = [
        account.orgName,
        account.class === "work" ? "trabalho" : "pessoal",
        account.emailMasked,
        `conta real ${account.accountHash}`,
      ]
        .filter((part): part is string => part !== null)
        .join(" · ");
      lines.push(`${account.id} (${where}): ${parts}`);
    } else if (entry.status === DiscoveryStatus.NoLogin) {
      lines.push(`${where}: sem login (nada registrado).`);
    } else {
      lines.push(`${where}: não consegui ler o .claude.json desta pasta (nada registrado).`);
    }
  }
  const real = new Set(
    entries.flatMap((entry) => (entry.account?.accountHash ? [entry.account.accountHash] : [])),
  );
  const withLogin = entries.filter((entry) => entry.account).length;
  if (withLogin > real.size)
    lines.push("", "Atenção: há pastas com a mesma conta real; elas serão tratadas como uma só.");
  if (saveRequested) {
    lines.push("", `Registro: ${added.length} nova(s), ${updated.length} atualizada(s).`);
  } else if (withLogin > 0) {
    lines.push("", "Nada foi gravado. Rode de novo com --save para registrar.");
  }
  return lines.join("\n");
}

function describeAllowed(allowed: { classes: readonly string[]; ids: readonly string[] }): string {
  const parts: string[] = [];
  if (allowed.classes.length > 0) parts.push(`classes ${allowed.classes.join(", ")}`);
  if (allowed.ids.length > 0) parts.push(`contas ${allowed.ids.join(", ")}`);
  return parts.length > 0 ? `aceita ${parts.join(" e ")}` : "não aceita nenhuma conta";
}

function toJson(value: unknown): string {
  return JSON.stringify(value, null, JSON_INDENT);
}
