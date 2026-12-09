import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, KeychainPort } from "../core/types.js";
import { hasModificationTime } from "../keychain/port.js";
import { readOauthAccount, removeIfEmpty, replaceOauthAccount } from "./claude-json.js";
import {
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_RECENT_WRITE_WINDOW_MS,
  JournalKind,
  type JournalKindName,
  SLOT_SERVICE,
  StepStatus,
  SwapOutcome,
  type SwapOutcomeName,
  SwapStep,
  type SwapStepName,
  stepNumber,
  VaultState,
} from "./constants.js";
import {
  type BackupEnvelope,
  decodeBackupEnvelope,
  encodeBackupEnvelope,
  looksLikeClaudeCredential,
  type VaultEnvelope,
} from "./envelope.js";
import { SwapRefusalCode, type SwapRefusalCodeName, SwapRefusedError } from "./errors.js";
import { accountHashOf, tryAccountHash } from "./identity.js";
import { type JournalRecord, JournalStore } from "./journal.js";
import { type LockHandle, type ProcessAliveCheck, SwapLock, systemProcessAlive } from "./lock.js";
import { collectSecrets, Redactor } from "./redaction.js";
import { type SwapState, SwapStateStore, swapStatePath } from "./state-store.js";
import { backupService, Vault } from "./vault.js";

/** Ganchos de injeção de falha para teste: rodam antes e depois do efeito de cada passo. */
export interface SwapHooks {
  beforeStep?(step: SwapStepName): void | Promise<void>;
  afterStep?(step: SwapStepName): void | Promise<void>;
}

export interface SwapConfig {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  /** Usuário do Mac: campo `acct` dos itens de Keychain (E01). */
  readonly keychainAccount: string;
  readonly clock: ClockPort;
  /** Padrão "Claude Code-credentials" (slot padrão, sem CLAUDE_CONFIG_DIR). */
  readonly slotService?: string;
  /** Padrão ~/.claude.json do `CCA_USER_HOME`. */
  readonly slotClaudeJson?: string;
  readonly recentWriteWindowMs?: number;
  readonly lockStaleMs?: number;
  readonly backupRetention?: number;
  readonly hooks?: SwapHooks;
  readonly isProcessAlive?: ProcessAliveCheck;
}

export interface PlanLine {
  readonly step: number;
  readonly text: string;
}

export interface SwapReport {
  readonly outcome: SwapOutcomeName;
  readonly journalId: string | null;
  readonly from: AccountId | null;
  readonly to: AccountId | null;
  /** Mensagens para o dono, em português curto, sem segredo. */
  readonly messages: readonly string[];
  readonly plan?: readonly PlanLine[];
  /** Só em `refused`: código estável do motivo, quando houver (ex.: slot incoerente). */
  readonly refusalCode?: SwapRefusalCodeName;
}

interface RunContext {
  readonly journal: JournalRecord;
  readonly redactor: Redactor;
  readonly touched: { credential: boolean; identity: boolean };
  backup?: BackupEnvelope;
  target?: VaultEnvelope;
  fromId: AccountId | null;
  fromHash: string | null;
  toHash: string | null;
  lockTookOver: boolean;
  /** Estado anterior ao commit, para desfazer se algo falhar depois de gravá-lo. */
  previousState?: SwapState;
}

class StepFailure extends Error {
  constructor(
    readonly step: SwapStepName,
    readonly original: unknown,
  ) {
    super(`falha no passo ${stepNumber(step)} (${step})`);
    this.name = "StepFailure";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "erro desconhecido";
}

/** Troca a quente do slot padrão: credencial + `oauthAccount` juntos, com diário, restauração e desfazer. */
export class HotSwapper {
  readonly vault: Vault;
  private readonly stateStore: SwapStateStore;
  private readonly journals: JournalStore;
  private readonly lock: SwapLock;
  private readonly slotService: string;
  private readonly slotJson: string;

  constructor(private readonly config: SwapConfig) {
    this.slotService = config.slotService ?? SLOT_SERVICE;
    this.slotJson = config.slotClaudeJson ?? config.paths.defaultClaudeJson;
    this.stateStore = new SwapStateStore(swapStatePath(config.paths));
    this.journals = new JournalStore(config.paths.journalDir, config.clock);
    this.lock = new SwapLock(
      join(config.paths.home, "swap.lock"),
      config.clock,
      config.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
      config.isProcessAlive ?? systemProcessAlive,
    );
    this.vault = new Vault({
      paths: config.paths,
      keychain: config.keychain,
      keychainAccount: config.keychainAccount,
      clock: config.clock,
      stateStore: this.stateStore,
      ...(config.slotService === undefined ? {} : { slotService: config.slotService }),
      ...(config.slotClaudeJson === undefined ? {} : { slotClaudeJson: config.slotClaudeJson }),
    });
  }

  loadState(): Promise<SwapState> {
    return this.stateStore.load();
  }

  listJournal(): Promise<JournalRecord[]> {
    return this.journals.list();
  }

  /**
   * Troca feita por fora do cca (ex.: "Switch account" da extensão do VS Code): o slot mostra outra conta do que o
   * estado diz. Ajusta o estado pelo que o slot mostra (por hash) e devolve um aviso; null se já estava coerente.
   * Só mexe no estado do cca: nunca toca no Keychain nem no .claude.json.
   */
  async syncWithSlot(): Promise<string | null> {
    const state = await this.stateStore.load();
    if (Object.keys(state.accounts).length === 0) {
      return null;
    }
    let hash: string | undefined;
    try {
      hash = tryAccountHash((await readOauthAccount(this.slotJson)).oauthAccount);
    } catch {
      return null; // arquivo ilegível: a própria troca recusa e explica
    }
    const active = state.activeAccountId === null ? undefined : state.accounts[state.activeAccountId];
    if (active !== undefined && active.accountHash === hash) {
      return null;
    }
    const match = Object.entries(state.accounts).find(
      ([, entry]) => hash !== undefined && entry.accountHash === hash,
    );
    if (active === undefined && match === undefined) {
      return null;
    }
    const now = this.config.clock.now().toISOString();
    const accounts = { ...state.accounts };
    for (const [id, entry] of Object.entries(accounts)) {
      if (match !== undefined && id === match[0]) {
        accounts[id] = { ...entry, state: VaultState.Active, vaultObsolete: true, updatedAt: now };
      } else if (entry.state === VaultState.Active) {
        accounts[id] = { ...entry, state: VaultState.Parked, vaultObsolete: true, updatedAt: now };
      }
    }
    await this.stateStore.save({ ...state, activeAccountId: match?.[0] ?? null, accounts });
    const previous = state.activeAccountId ?? "nenhuma";
    return match === undefined
      ? `a conta foi trocada por fora do cca (antes: ${previous}); a conta que está no slot agora não está no cofre`
      : `a conta foi trocada por fora do cca (antes: ${previous}, agora: ${match[0]}); estado ajustado. A cópia de ${previous} no cofre é a de antes da troca`;
  }

  /** `--dry-run`: mostra o plano sem tocar em nada (só lê o estado e confere se o item do cofre existe). */
  async plan(to: AccountId): Promise<SwapReport> {
    try {
      const external = await this.syncWithSlot();
      const state = await this.stateStore.load();
      const entry = state.accounts[to];
      if (entry === undefined || !(await this.vault.has(to))) {
        throw new SwapRefusedError(
          `a conta ${to} não está no cofre; rode "cca vault import ${to} --from <pasta|slot>"`,
        );
      }
      const from = state.activeAccountId;
      if (from === to) {
        return {
          outcome: SwapOutcome.Noop,
          journalId: null,
          from,
          to,
          messages: [`a conta ${to} já é a ativa; nada a fazer`],
        };
      }
      const messages: string[] = ["simulação: nada foi alterado no slot"];
      if (external !== null) {
        messages.unshift(external);
      }
      if (entry.vaultObsolete && entry.state === VaultState.Parked) {
        messages.push(`atenção: a cópia de ${to} no cofre pode estar velha`);
      }
      if (entry.sourceFolder !== null) {
        messages.push(`atenção: ${to} veio de uma pasta que ainda pode ter a mesma credencial viva`);
      }
      return {
        outcome: SwapOutcome.Noop,
        journalId: null,
        from,
        to,
        messages,
        plan: this.describePlan(from, to),
      };
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        return { outcome: SwapOutcome.Refused, journalId: null, from: null, to, messages: [error.message] };
      }
      throw error;
    }
  }

  async swap(to: AccountId): Promise<SwapReport> {
    const external = await this.syncWithSlot();
    const report = await this.run(JournalKind.Swap, to);
    return external === null ? report : { ...report, messages: [external, ...report.messages] };
  }

  /** Reverte a última troca concluída: troca de volta para a conta de saída (preserva tokens renovados). */
  async undo(): Promise<SwapReport> {
    const records = await this.journals.list();
    const last = [...records]
      .reverse()
      .find((record) => record.outcome === SwapOutcome.Committed && record.undoneBy === null);
    if (last === undefined || last.to === null) {
      return refusal("não há troca concluída para desfazer");
    }
    if (last.from === null) {
      return refusal("a última troca não tinha conta de saída; não há para onde voltar");
    }
    const state = await this.stateStore.load();
    if (state.activeAccountId !== last.to) {
      return refusal(
        "a conta ativa mudou depois da última troca (fora do cca); não desfaço sozinho, confira com 'cca vault list'",
      );
    }
    const report = await this.run(JournalKind.Undo, last.from, last.id);
    if (report.outcome === SwapOutcome.Committed && report.journalId !== null) {
      last.undoneBy = report.journalId;
      await this.journals.save(last);
    }
    return report;
  }

  /**
   * Restaura o slot a partir do backup de uma troca (uso manual depois de `restore_failed`). Atenção: renovações
   * de token feitas depois da troca, no slot, são perdidas; por isso o desfazer comum é preferível.
   */
  async restore(journalId: string): Promise<SwapReport> {
    const original = await this.journals.get(journalId);
    if (original === undefined || original.backupService === null) {
      return refusal("não encontrei diário com backup para esse identificador");
    }
    let handle: LockHandle;
    try {
      handle = await this.lock.acquire();
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        return refusal(error.message);
      }
      throw error;
    }
    const journal = await this.journals.create({
      kind: JournalKind.Restore,
      from: original.to,
      to: original.from,
      fromHash: original.toHash,
      toHash: original.fromHash,
      undoOf: original.id,
    });
    journal.backupService = original.backupService;
    const redactor = new Redactor();
    try {
      const text = await this.config.keychain.read(original.backupService, this.config.keychainAccount);
      if (text === undefined) {
        throw new SwapRefusedError("o item de backup dessa troca não existe mais no cofre");
      }
      const backup = decodeBackupEnvelope(text);
      redactor.add(collectSecrets(backup.slotCredential ?? "", backup.oauthAccount ?? undefined));
      await this.journals.markStep(journal, SwapStep.Lock, StepStatus.Done);
      await this.applyBackup(backup, { credential: true, identity: true });
      const state = await this.stateStore.load();
      await this.resyncState(state, journal.id);
      await this.journals.finish(journal, SwapOutcome.Restored, "slot restaurado a partir do backup");
      return {
        outcome: SwapOutcome.Restored,
        journalId: journal.id,
        from: original.to,
        to: original.from,
        messages: ["slot restaurado a partir do backup da troca"],
      };
    } catch (error) {
      const reason = redactor.apply(errorMessage(error));
      const outcome = error instanceof SwapRefusedError ? SwapOutcome.Refused : SwapOutcome.RestoreFailed;
      await this.journals.finish(journal, outcome, reason);
      return { outcome, journalId: journal.id, from: original.to, to: original.from, messages: [reason] };
    } finally {
      await handle.release();
    }
  }

  private describePlan(from: AccountId | null, to: AccountId): PlanLine[] {
    const outgoing = from ?? "(slot vazio)";
    return [
      { step: 1, text: "pegar a trava exclusiva do cca e conferir que não há escrita recente no slot" },
      { step: 2, text: "guardar no cofre um backup do item do slot e do bloco oauthAccount atuais" },
      {
        step: 3,
        text: `ler o slot ativo e devolver ao cofre a conta de saída (${outgoing}), com o token mais novo`,
      },
      { step: 4, text: `gravar no slot a credencial da conta de entrada (${to})` },
      {
        step: 5,
        text: `trocar só a chave oauthAccount do .claude.json pela de ${to} (arquivo temporário + rename)`,
      },
      { step: 6, text: "conferir que credencial e identidade são da mesma conta; senão restaurar do backup" },
      { step: 7, text: "atualizar o estado (entrada ativa, saída guardada) e liberar a trava" },
    ];
  }

  private async run(kind: JournalKindName, to: AccountId, undoOf?: string): Promise<SwapReport> {
    let handle: LockHandle;
    try {
      handle = await this.lock.acquire();
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        return refusal(error.message, to);
      }
      throw error;
    }
    try {
      const journal = await this.journals.create({
        kind,
        from: null,
        to,
        fromHash: null,
        toHash: null,
        ...(undoOf === undefined ? {} : { undoOf }),
      });
      const context: RunContext = {
        journal,
        redactor: new Redactor(),
        touched: { credential: false, identity: false },
        fromId: null,
        fromHash: null,
        toHash: null,
        lockTookOver: handle.tookOverStale,
      };
      return await this.execute(context, to);
    } finally {
      await handle.release();
    }
  }

  private async execute(context: RunContext, to: AccountId): Promise<SwapReport> {
    const { journal } = context;
    try {
      const noop = await this.step(context, SwapStep.Lock, () => this.preflight(context, to));
      if (noop === "noop") {
        await this.journals.finish(journal, SwapOutcome.Noop, `a conta ${to} já é a ativa`);
        return {
          outcome: SwapOutcome.Noop,
          journalId: journal.id,
          from: to,
          to,
          messages: [`a conta ${to} já é a ativa; nada a fazer`],
        };
      }
      await this.step(context, SwapStep.Backup, () => this.backupSlot(context));
      if (context.fromId !== null) {
        await this.step(context, SwapStep.ReturnOutgoing, () => this.returnOutgoing(context));
      } else {
        await this.journals.markStep(
          journal,
          SwapStep.ReturnOutgoing,
          StepStatus.Done,
          "slot sem conta de saída",
        );
      }
      await this.step(context, SwapStep.WriteCredential, () => this.writeCredential(context));
      await this.step(context, SwapStep.WriteIdentity, () => this.writeIdentity(context));
      await this.step(context, SwapStep.Verify, () => this.verify(context));
      await this.step(context, SwapStep.Commit, () => this.commit(context, to));
      const messages = [
        `conta ativa agora: ${to}${context.fromId === null ? "" : ` (devolvi ${context.fromId} ao cofre)`}`,
      ];
      if (context.lockTookOver) {
        messages.push("a trava de uma troca anterior estava vencida e foi assumida");
      }
      await this.journals.finish(journal, SwapOutcome.Committed, null);
      return { outcome: SwapOutcome.Committed, journalId: journal.id, from: context.fromId, to, messages };
    } catch (error) {
      return this.handleFailure(context, to, error);
    }
  }

  private async handleFailure(context: RunContext, to: AccountId, error: unknown): Promise<SwapReport> {
    const { journal } = context;
    const failedStep = error instanceof StepFailure ? error.step : null;
    const cause = error instanceof StepFailure ? error.original : error;
    const reason = context.redactor.apply(errorMessage(cause));
    journal.failedStep = failedStep;
    if (cause instanceof SwapRefusedError) {
      await this.journals.finish(journal, SwapOutcome.Refused, reason);
      return {
        outcome: SwapOutcome.Refused,
        journalId: journal.id,
        from: context.fromId,
        to,
        messages: [reason],
        ...(cause.code === null ? {} : { refusalCode: cause.code }),
      };
    }
    try {
      await this.rollback(context);
    } catch (restoreError) {
      const restoreReason = context.redactor.apply(errorMessage(restoreError));
      const full = `${reason}; a restauração também falhou: ${restoreReason}`;
      await this.journals.finish(journal, SwapOutcome.RestoreFailed, full);
      return {
        outcome: SwapOutcome.RestoreFailed,
        journalId: journal.id,
        from: context.fromId,
        to,
        messages: [
          `a troca falhou e a restauração automática também falhou: ${restoreReason}`,
          `o backup está no cofre; rode "cca swap --restore ${journal.id}" com você presente`,
        ],
      };
    }
    await this.journals.finish(journal, SwapOutcome.RolledBack, reason);
    return {
      outcome: SwapOutcome.RolledBack,
      journalId: journal.id,
      from: context.fromId,
      to,
      messages: [
        `a troca falhou${failedStep === null ? "" : ` no passo ${stepNumber(failedStep)}`} e o estado anterior foi restaurado: ${reason}`,
      ],
    };
  }

  /** Executa um passo: diário antes e depois, ganchos de teste, e falha encapsulada. */
  private async step<T>(context: RunContext, step: SwapStepName, action: () => Promise<T>): Promise<T> {
    const { journal } = context;
    await this.journals.markStep(journal, step, StepStatus.Started);
    try {
      await this.config.hooks?.beforeStep?.(step);
      const result = await action();
      await this.config.hooks?.afterStep?.(step);
      await this.journals.markStep(journal, step, StepStatus.Done);
      return result;
    } catch (error) {
      await this.journals.markStep(
        journal,
        step,
        StepStatus.Failed,
        context.redactor.apply(errorMessage(error)),
      );
      throw new StepFailure(step, error);
    }
  }

  /** Passo 1 (depois da trava): confere o cofre, identifica a conta de saída e recusa se houver risco. */
  private async preflight(context: RunContext, to: AccountId): Promise<"noop" | "go"> {
    const target = await this.vault.get(to);
    context.target = target;
    context.redactor.add(collectSecrets(target.credential, target.oauthAccount));
    const toHash = accountHashOf(target.oauthAccount);
    context.toHash = toHash;
    context.journal.toHash = toHash;
    const state = await this.stateStore.load();
    const entry = state.accounts[to];
    if (entry === undefined || entry.accountHash !== toHash) {
      throw new SwapRefusedError(
        `o estado e o cofre não concordam sobre a conta ${to}; reimporte com "cca vault import"`,
      );
    }

    const slot = await readOauthAccount(this.slotJson);
    context.redactor.add(collectSecrets("", slot.oauthAccount));
    const currentHash = tryAccountHash(slot.oauthAccount);
    if (currentHash === toHash) {
      return "noop";
    }
    const slotCredential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    if (slotCredential !== undefined) {
      context.redactor.add(collectSecrets(slotCredential, undefined));
    }
    if (currentHash === undefined) {
      if (slotCredential !== undefined) {
        throw new SwapRefusedError(
          "o slot tem credencial mas não tem identidade (oauthAccount); estado incoerente, não troco",
          SwapRefusalCode.IncoherentSlot,
        );
      }
      context.fromId = null; // slot vazio: só entra a conta nova
    } else {
      const outgoing = Object.entries(state.accounts).find(([, value]) => value.accountHash === currentHash);
      if (outgoing === undefined) {
        throw new SwapRefusedError(
          `a conta que está no slot (hash ${currentHash}) não está no cofre; guarde-a antes com "cca vault import <id> --from slot", senão ela se perde`,
        );
      }
      if (slotCredential === undefined) {
        throw new SwapRefusedError(
          "o slot tem identidade mas não tem credencial; estado incoerente, não troco",
          SwapRefusalCode.IncoherentSlot,
        );
      }
      context.fromId = outgoing[0];
      context.fromHash = currentHash;
      context.journal.from = outgoing[0];
      context.journal.fromHash = currentHash;
    }
    await this.assertNoRecentWrite(state);
    return "go";
  }

  private async assertNoRecentWrite(state: SwapState): Promise<void> {
    const windowMs = this.config.recentWriteWindowMs ?? DEFAULT_RECENT_WRITE_WINDOW_MS;
    if (windowMs <= 0) {
      return;
    }
    const times: number[] = [];
    if (hasModificationTime(this.config.keychain)) {
      const item = await this.config.keychain.modifiedAt(this.slotService, this.config.keychainAccount);
      if (item !== undefined) {
        times.push(item.getTime());
      }
    }
    try {
      times.push((await stat(this.slotJson)).mtime.getTime());
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") {
        throw error;
      }
    }
    if (times.length === 0) {
      return;
    }
    const newest = Math.max(...times);
    const ownWrite = state.lastSwap === null ? 0 : new Date(state.lastSwap.finishedAt).getTime();
    const age = this.config.clock.now().getTime() - newest;
    if (newest > ownWrite && age >= 0 && age < windowMs) {
      throw new SwapRefusedError(
        `houve escrita no slot há ${Math.round(age / 1000)} s (janela de ${Math.round(windowMs / 1000)} s): algum Claude Code pode estar renovando a credencial; tente de novo em instantes`,
        SwapRefusalCode.RecentSlotWrite,
      );
    }
  }

  /** Passo 2: backup do item do slot e do bloco oauthAccount, no cofre (não em arquivo claro). */
  private async backupSlot(context: RunContext): Promise<void> {
    const slotCredential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    const snapshot = await readOauthAccount(this.slotJson);
    const encoded = encodeBackupEnvelope(
      slotCredential,
      snapshot.oauthAccount,
      snapshot.exists,
      this.config.clock.now(),
    );
    context.backup = decodeBackupEnvelope(encoded);
    const service = backupService(context.journal.id);
    await this.config.keychain.write(service, this.config.keychainAccount, encoded);
    const stored = await this.config.keychain.read(service, this.config.keychainAccount);
    if (stored !== encoded) {
      throw new Error("a releitura do backup no cofre não confere");
    }
    context.journal.backupService = service;
  }

  /** Passo 3: devolve ao cofre a conta de saída, com o token que estiver vivo no slot agora (pode ser mais novo). */
  private async returnOutgoing(context: RunContext): Promise<void> {
    const { backup, fromId, fromHash } = context;
    if (
      backup === undefined ||
      fromId === null ||
      backup.slotCredential === null ||
      backup.oauthAccount === null
    ) {
      throw new Error("faltam dados do slot para devolver a conta de saída");
    }
    if (!looksLikeClaudeCredential(backup.slotCredential)) {
      throw new Error("a credencial do slot não tem a forma esperada; não devolvo ao cofre");
    }
    if (tryAccountHash(backup.oauthAccount) !== fromHash) {
      throw new Error("a identidade do slot mudou durante a troca");
    }
    await this.vault.put(fromId, backup.slotCredential, backup.oauthAccount);
  }

  /** Passo 4: grava no slot a credencial da conta de entrada. */
  private async writeCredential(context: RunContext): Promise<void> {
    const { target } = context;
    if (target === undefined) {
      throw new Error("conta de entrada não carregada");
    }
    context.touched.credential = true;
    await this.config.keychain.write(this.slotService, this.config.keychainAccount, target.credential);
  }

  /** Passo 5: grava só a chave oauthAccount (ler, aplicar, gravar, rename atômico, reler). */
  private async writeIdentity(context: RunContext): Promise<void> {
    const { target } = context;
    if (target === undefined) {
      throw new Error("conta de entrada não carregada");
    }
    context.touched.identity = true;
    await replaceOauthAccount(this.slotJson, target.oauthAccount);
  }

  /** Passo 6: credencial e identidade do slot são da conta de entrada; a devolução ficou íntegra. */
  private async verify(context: RunContext): Promise<void> {
    const { target, backup, fromId, toHash } = context;
    if (target === undefined || toHash === null) {
      throw new Error("sem dados para verificar");
    }
    const credential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    if (credential !== target.credential) {
      throw new Error("verificação: a credencial do slot não é a da conta de entrada");
    }
    const identity = (await readOauthAccount(this.slotJson)).oauthAccount;
    if (
      identity === undefined ||
      tryAccountHash(identity) !== toHash ||
      !isDeepStrictEqual(identity, target.oauthAccount)
    ) {
      throw new Error("verificação: a identidade do slot não é a da conta de entrada (conta híbrida)");
    }
    if (fromId !== null && backup?.slotCredential !== null && backup?.slotCredential !== undefined) {
      const returned = await this.vault.get(fromId);
      if (returned.credential !== backup.slotCredential) {
        throw new Error("verificação: a devolução da conta de saída ao cofre não confere");
      }
    }
  }

  /** Passo 7: estado novo, diário de fechamento e limpeza de backups antigos. */
  private async commit(context: RunContext, to: AccountId): Promise<void> {
    const now = this.config.clock.now().toISOString();
    const state = await this.stateStore.load();
    context.previousState = state;
    const accounts = { ...state.accounts };
    const incoming = accounts[to];
    if (incoming === undefined) {
      throw new Error("conta de entrada sumiu do estado");
    }
    if (context.fromId !== null) {
      const outgoing = accounts[context.fromId];
      if (outgoing !== undefined) {
        accounts[context.fromId] = {
          ...outgoing,
          state: VaultState.Parked,
          vaultObsolete: false,
          updatedAt: now,
        };
      }
    }
    accounts[to] = { ...incoming, state: VaultState.Active, vaultObsolete: true, updatedAt: now };
    await this.stateStore.save({
      ...state,
      activeAccountId: to,
      accounts,
      lastSwap: { journalId: context.journal.id, finishedAt: this.config.clock.now().toISOString() },
    });
    await this.pruneBackups(context.journal.id);
  }

  private async pruneBackups(currentId: string): Promise<void> {
    const keep = this.config.backupRetention ?? DEFAULT_BACKUP_RETENTION;
    const records = await this.journals.list();
    const withBackup = records.filter(
      (record) =>
        record.backupService !== null &&
        (record.outcome === SwapOutcome.Committed || record.id === currentId),
    );
    for (const record of withBackup.slice(0, Math.max(0, withBackup.length - keep))) {
      if (record.backupService !== null) {
        await this.config.keychain
          .delete(record.backupService, this.config.keychainAccount)
          .catch(() => undefined);
      }
    }
  }

  /** Restauração automática depois de falha: só desfaz o que a troca chegou a tocar. */
  private async rollback(context: RunContext): Promise<void> {
    if (context.previousState !== undefined) {
      await this.stateStore.save(context.previousState);
    }
    if (!context.touched.credential && !context.touched.identity) {
      return;
    }
    if (context.backup === undefined) {
      throw new Error("não há backup em memória para restaurar");
    }
    await this.applyBackup(context.backup, context.touched);
  }

  private async applyBackup(
    backup: BackupEnvelope,
    parts: { credential: boolean; identity: boolean },
  ): Promise<void> {
    if (parts.credential) {
      if (backup.slotCredential === null) {
        await this.config.keychain.delete(this.slotService, this.config.keychainAccount);
      } else {
        await this.config.keychain.write(
          this.slotService,
          this.config.keychainAccount,
          backup.slotCredential,
        );
      }
    }
    if (parts.identity) {
      await replaceOauthAccount(this.slotJson, backup.oauthAccount ?? undefined);
      if (!backup.claudeJsonExisted) {
        await removeIfEmpty(this.slotJson);
      }
    }
    // Releitura: a restauração só vale se a releitura bater com o backup.
    if (parts.credential) {
      const credential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
      if ((credential ?? null) !== backup.slotCredential) {
        throw new Error("a releitura do slot depois de restaurar não confere com o backup");
      }
    }
    if (parts.identity) {
      const identity = (await readOauthAccount(this.slotJson)).oauthAccount;
      if (!isDeepStrictEqual(identity ?? null, backup.oauthAccount)) {
        throw new Error("a releitura da identidade depois de restaurar não confere com o backup");
      }
    }
  }

  /** Depois de restauração manual: a conta ativa é a que o slot mostra (por hash). */
  private async resyncState(state: SwapState, journalId: string): Promise<void> {
    const slot = (await readOauthAccount(this.slotJson)).oauthAccount;
    const hash = tryAccountHash(slot);
    const now = this.config.clock.now().toISOString();
    const accounts = { ...state.accounts };
    let active: AccountId | null = null;
    for (const [id, entry] of Object.entries(accounts)) {
      if (hash !== undefined && entry.accountHash === hash) {
        active = id;
        accounts[id] = { ...entry, state: VaultState.Active, vaultObsolete: true, updatedAt: now };
      } else if (entry.state === VaultState.Active) {
        accounts[id] = { ...entry, state: VaultState.Parked, vaultObsolete: true, updatedAt: now };
      }
    }
    await this.stateStore.save({
      ...state,
      activeAccountId: active,
      accounts,
      lastSwap: { journalId, finishedAt: now },
    });
  }
}

function refusal(message: string, to: AccountId | null = null): SwapReport {
  return { outcome: SwapOutcome.Refused, journalId: null, from: null, to, messages: [message] };
}
