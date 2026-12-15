import { stat } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Origin, type OriginName } from "../core/origin.js";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, KeychainPort } from "../core/types.js";
import { hasModificationTime } from "../keychain/port.js";
import { readOauthAccount, removeIfEmpty, replaceOauthAccount } from "./claude-json.js";
import {
  DEFAULT_BACKUP_RETENTION,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_RECENT_WRITE_WINDOW_MS,
  DEFAULT_URGENT_RECENT_WRITE_WINDOW_MS,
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
  refreshTokenOf,
  type VaultEnvelope,
} from "./envelope.js";
import {
  SlotOverwrittenError,
  SwapRefusalCode,
  type SwapRefusalCodeName,
  SwapRefusedError,
} from "./errors.js";
import { accountHashOf, tryAccountHash } from "./identity.js";
import { type JournalRecord, JournalStore } from "./journal.js";
import {
  type LockHandle,
  type LockWait,
  type ProcessAliveCheck,
  SwapLock,
  systemProcessAlive,
} from "./lock.js";
import { collectSecrets, Redactor } from "./redaction.js";
import { type SwapState, SwapStateStore, swapStatePath } from "./state-store.js";
import { backupService, Vault } from "./vault.js";

/** Fault-injection hooks for tests: run before and after the effect of each step. */
export interface SwapHooks {
  beforeStep?(step: SwapStepName): void | Promise<void>;
  afterStep?(step: SwapStepName): void | Promise<void>;
}

export interface SwapConfig {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  /** The Mac user: the `acct` field of Keychain items. */
  readonly keychainAccount: string;
  readonly clock: ClockPort;
  /** Defaults to "Claude Code-credentials" (the default slot, with no CLAUDE_CONFIG_DIR). */
  readonly slotService?: string;
  /** Defaults to the `CCA_USER_HOME` ~/.claude.json. */
  readonly slotClaudeJson?: string;
  /** Strict window (manual and non-urgent swaps): a slot written more recently than this refuses the swap. */
  readonly recentWriteWindowMs?: number;
  /** Window of an urgent swap; the smaller of this and `recentWriteWindowMs` applies. Defaults to 2 s. */
  readonly urgentRecentWriteWindowMs?: number;
  readonly lockStaleMs?: number;
  readonly backupRetention?: number;
  readonly hooks?: SwapHooks;
  readonly isProcessAlive?: ProcessAliveCheck;
}

/** How one swap request behaves; the default is the strict, fail-fast manual behaviour. */
export interface SwapOptions extends LockWait {
  /**
   * An urgent exit (the active account is at its limit): uses the short recent-write window, relying on the exclusive
   * lock, the atomic writes and the post-write verification instead of refusing for a long time.
   */
  readonly urgent?: boolean;
  /** Who asked for the swap; recorded in the journal. Defaults to `manual-swap`. */
  readonly origin?: OriginName;
  /** Which agent asked, through the MCP server (a label, never a secret); recorded in the journal. */
  readonly requestedBy?: string;
  /** Code of the automatic decision behind the swap; recorded in the journal as `reasonCode`. */
  readonly reasonCode?: string;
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
  /** Short plain-English messages for the user, free of secrets. */
  readonly messages: readonly string[];
  readonly plan?: readonly PlanLine[];
  /** Only on `refused`: stable reason code, when there is one (e.g. incoherent slot). */
  readonly refusalCode?: SwapRefusalCodeName;
  /** Only on `rolled_back` and `restore_failed`: the step that failed. */
  readonly failedStep?: SwapStepName;
  /** Only on `rolled_back`: verification found the slot overwritten by something else during the swap. */
  readonly slotOverwritten?: true;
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
  readonly urgent: boolean;
  /** State before the commit, to roll back if saving the new state fails. */
  previousState?: SwapState;
  /** Non-fatal problems after the swap succeeded (for example a failed backup cleanup), shown to the user. */
  readonly warnings: string[];
}

class StepFailure extends Error {
  constructor(
    readonly step: SwapStepName,
    readonly original: unknown,
  ) {
    super(`failure at step ${stepNumber(step)} (${step})`);
    this.name = "StepFailure";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "unknown error";
}

/** How long a change to the vault waits for a swap in progress to finish. */
const EXCLUSIVE_WAIT_MS = 5000;

/** Hot swap of the default slot: credential + `oauthAccount` together, with journal, restore and undo. */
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
      withLock: (work) => this.withExclusiveLock(work),
      ...(config.slotService === undefined ? {} : { slotService: config.slotService }),
      ...(config.slotClaudeJson === undefined ? {} : { slotClaudeJson: config.slotClaudeJson }),
    });
  }

  loadState(): Promise<SwapState> {
    return this.stateStore.load();
  }

  /** Runs `work` holding the same exclusive lock a swap takes (waits a few seconds for a swap in progress). */
  private async withExclusiveLock<T>(work: () => Promise<T>): Promise<T> {
    const handle = await this.lock.acquire({ waitMs: EXCLUSIVE_WAIT_MS });
    try {
      return await work();
    } finally {
      await handle.release();
    }
  }

  listJournal(): Promise<JournalRecord[]> {
    return this.journals.list();
  }

  /**
   * Swap done outside cca (e.g. the VS Code extension's "Switch account"): the slot shows a different account
   * than the state says. Adjusts the state to what the slot shows (by hash) and returns a notice; null if it was
   * already consistent. Only touches cca's state: never the Keychain or the .claude.json.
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
      return null; // unreadable file: the swap itself refuses and explains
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
        accounts[id] = {
          ...entry,
          state: VaultState.Parked,
          vaultObsolete: entry.vaultIndependent !== true,
          updatedAt: now,
        };
      }
    }
    await this.stateStore.save({ ...state, activeAccountId: match?.[0] ?? null, accounts });
    const previous = state.activeAccountId ?? "none";
    return match === undefined
      ? `the account was switched outside cca (before: ${previous}); the account now in the slot is not in the vault`
      : `the account was switched outside cca (before: ${previous}, now: ${match[0]}); state adjusted. The vault copy of ${previous} is the one from before the switch`;
  }

  /** `--dry-run`: shows the plan without touching anything (only reads the state and checks the vault item exists). */
  async plan(to: AccountId): Promise<SwapReport> {
    try {
      const external = await this.syncWithSlot();
      const state = await this.stateStore.load();
      const entry = state.accounts[to];
      if (entry === undefined || !(await this.vault.has(to))) {
        throw new SwapRefusedError(
          `account ${to} is not in the vault; run "cca vault import ${to} --from <folder|slot>"`,
          SwapRefusalCode.NoLogin,
        );
      }
      const from = state.activeAccountId;
      if (from === to) {
        return {
          outcome: SwapOutcome.Noop,
          journalId: null,
          from,
          to,
          messages: [`account ${to} is already active; nothing to do`],
        };
      }
      const messages: string[] = ["dry run: nothing was changed in the slot"];
      if (external !== null) {
        messages.unshift(external);
      }
      if (entry.vaultObsolete && entry.state === VaultState.Parked) {
        messages.push(`warning: the vault copy of ${to} may be stale`);
      }
      if (entry.sourceFolder !== null) {
        messages.push(`warning: ${to} came from a folder that may still hold the same live credential`);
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
        return {
          outcome: SwapOutcome.Refused,
          journalId: null,
          from: null,
          to,
          messages: [error.message],
          ...(error.code === null ? {} : { refusalCode: error.code }),
        };
      }
      throw error;
    }
  }

  async swap(to: AccountId, options: SwapOptions = {}): Promise<SwapReport> {
    const external = await this.syncWithSlot();
    const report = await this.run(JournalKind.Swap, to, undefined, options);
    return external === null ? report : { ...report, messages: [external, ...report.messages] };
  }

  /** The swap that `undo` would revert (the last committed one not yet undone). Reads only; nothing changes. */
  async lastUndoable(): Promise<JournalRecord | undefined> {
    return [...(await this.journals.list())]
      .reverse()
      .find((record) => record.outcome === SwapOutcome.Committed && record.undoneBy === null);
  }

  /** Reverts the last completed swap: swaps back to the outgoing account (preserves refreshed tokens). */
  async undo(options: SwapOptions = {}): Promise<SwapReport> {
    const last = await this.lastUndoable();
    if (last === undefined || last.to === null) {
      return refusal("there is no completed swap to undo");
    }
    if (last.from === null) {
      return refusal("the last swap had no outgoing account; there is nowhere to go back to");
    }
    const state = await this.stateStore.load();
    if (state.activeAccountId !== last.to) {
      return refusal(
        "the active account changed after the last swap (outside cca); I will not undo it automatically, check with 'cca vault list'",
      );
    }
    const report = await this.run(JournalKind.Undo, last.from, last.id, {
      origin: Origin.ManualSwap,
      ...options,
    });
    if (report.outcome === SwapOutcome.Committed && report.journalId !== null) {
      last.undoneBy = report.journalId;
      await this.journals.save(last);
    }
    return report;
  }

  /**
   * Restores the slot from a swap's backup (manual use after `restore_failed`). Note: token refreshes done in the
   * slot after the swap are lost, which is why a regular undo is preferable.
   */
  async restore(journalId: string): Promise<SwapReport> {
    const original = await this.journals.get(journalId);
    if (original === undefined || original.backupService === null) {
      return refusal("no journal with a backup was found for that identifier");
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
      origin: Origin.ManualSwap,
    });
    journal.backupService = original.backupService;
    const redactor = new Redactor();
    try {
      const text = await this.config.keychain.read(original.backupService, this.config.keychainAccount);
      if (text === undefined) {
        throw new SwapRefusedError("the backup item for that swap no longer exists in the vault");
      }
      const backup = decodeBackupEnvelope(text);
      redactor.add(collectSecrets(backup.slotCredential ?? "", backup.oauthAccount ?? undefined));
      await this.journals.markStep(journal, SwapStep.Lock, StepStatus.Done);
      await this.applyBackup(backup, { credential: true, identity: true });
      const state = await this.stateStore.load();
      await this.resyncState(state, journal.id);
      await this.journals.finish(journal, SwapOutcome.Restored, "slot restored from the backup");
      return {
        outcome: SwapOutcome.Restored,
        journalId: journal.id,
        from: original.to,
        to: original.from,
        messages: ["slot restored from the swap backup"],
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
    const outgoing = from ?? "(empty slot)";
    return [
      { step: 1, text: "take cca's exclusive lock and check there is no recent write to the slot" },
      { step: 2, text: "store in the vault a backup of the current slot item and oauthAccount block" },
      {
        step: 3,
        text: `read the active slot and return the outgoing account (${outgoing}) to the vault, with the newest token`,
      },
      { step: 4, text: `write the incoming account's credential (${to}) to the slot` },
      {
        step: 5,
        text: `replace only the .claude.json oauthAccount key with that of ${to} (temporary file + rename)`,
      },
      {
        step: 6,
        text: "check that credential and identity belong to the same account; otherwise restore from the backup",
      },
      { step: 7, text: "update the state (incoming active, outgoing parked) and release the lock" },
    ];
  }

  private async run(
    kind: JournalKindName,
    to: AccountId,
    undoOf: string | undefined,
    options: SwapOptions,
  ): Promise<SwapReport> {
    let handle: LockHandle;
    try {
      handle = await this.lock.acquire(options);
    } catch (error) {
      if (error instanceof SwapRefusedError) {
        return refusal(error.message, to, error.code);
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
        origin: options.origin ?? Origin.ManualSwap,
        ...(undoOf === undefined ? {} : { undoOf }),
        ...(options.requestedBy === undefined ? {} : { requestedBy: options.requestedBy }),
        ...(options.reasonCode === undefined ? {} : { reasonCode: options.reasonCode }),
      });
      const context: RunContext = {
        journal,
        redactor: new Redactor(),
        touched: { credential: false, identity: false },
        fromId: null,
        fromHash: null,
        toHash: null,
        lockTookOver: handle.tookOverStale,
        urgent: options.urgent === true,
        warnings: [],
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
        await this.journals.finish(journal, SwapOutcome.Noop, `account ${to} is already active`);
        return {
          outcome: SwapOutcome.Noop,
          journalId: journal.id,
          from: to,
          to,
          messages: [`account ${to} is already active; nothing to do`],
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
          "slot has no outgoing account",
        );
      }
      await this.step(context, SwapStep.WriteCredential, () => this.writeCredential(context));
      await this.step(context, SwapStep.WriteIdentity, () => this.writeIdentity(context));
      await this.step(context, SwapStep.Verify, () => this.verify(context));
      await this.step(context, SwapStep.Commit, () => this.commit(context, to));
      const messages = [
        `active account is now ${to}${context.fromId === null ? "" : ` (returned ${context.fromId} to the vault)`}`,
      ];
      if (context.lockTookOver) {
        messages.push("the lock from a previous swap had expired and was taken over");
      }
      messages.push(...context.warnings);
      await this.journals.finish(
        journal,
        SwapOutcome.Committed,
        context.warnings.length === 0 ? null : context.warnings.join("; "),
      );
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
      const full = `${reason}; the restore also failed: ${restoreReason}`;
      await this.journals.finish(journal, SwapOutcome.RestoreFailed, full);
      return {
        outcome: SwapOutcome.RestoreFailed,
        journalId: journal.id,
        from: context.fromId,
        to,
        messages: [
          `the swap failed and the automatic restore also failed: ${restoreReason}`,
          `the backup is in the vault; run "cca swap --restore ${journal.id}" while you are present`,
        ],
        ...(failedStep === null ? {} : { failedStep }),
      };
    }
    await this.journals.finish(journal, SwapOutcome.RolledBack, reason);
    return {
      outcome: SwapOutcome.RolledBack,
      journalId: journal.id,
      from: context.fromId,
      to,
      messages: [
        `the swap failed${failedStep === null ? "" : ` at step ${stepNumber(failedStep)}`} and the previous state was restored: ${reason}`,
      ],
      ...(failedStep === null ? {} : { failedStep }),
      ...(cause instanceof SlotOverwrittenError ? { slotOverwritten: true as const } : {}),
    };
  }

  /** Runs a step: journal before and after, test hooks, and the failure wrapped. */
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

  /** Step 1 (after the lock): checks the vault, identifies the outgoing account and refuses if there is risk. */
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
        `the state and the vault disagree about account ${to}; re-import with "cca vault import"`,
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
          "the slot has a credential but no identity (oauthAccount); inconsistent state, not swapping",
          SwapRefusalCode.IncoherentSlot,
        );
      }
      context.fromId = null; // empty slot: only the new account goes in
    } else {
      const outgoing = Object.entries(state.accounts).find(([, value]) => value.accountHash === currentHash);
      if (outgoing === undefined) {
        throw new SwapRefusedError(
          `the account in the slot (hash ${currentHash}) is not in the vault; store it first with "cca vault import <id> --from slot", otherwise it would be lost`,
        );
      }
      if (slotCredential === undefined) {
        throw new SwapRefusedError(
          "the slot has an identity but no credential; inconsistent state, not swapping",
          SwapRefusalCode.IncoherentSlot,
        );
      }
      context.fromId = outgoing[0];
      context.fromHash = currentHash;
      context.journal.from = outgoing[0];
      context.journal.fromHash = currentHash;
    }
    await this.assertNoRecentWrite(state, context.urgent);
    return "go";
  }

  private async assertNoRecentWrite(state: SwapState, urgent: boolean): Promise<void> {
    const strictMs = this.config.recentWriteWindowMs ?? DEFAULT_RECENT_WRITE_WINDOW_MS;
    const windowMs = urgent
      ? Math.min(strictMs, this.config.urgentRecentWriteWindowMs ?? DEFAULT_URGENT_RECENT_WRITE_WINDOW_MS)
      : strictMs;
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
    if (newest > ownWrite && age < windowMs) {
      // A modification time in the future (clock skew, or a process with a different clock) is not older than the
      // window: it counts as a recent write instead of slipping past the guard.
      const when =
        age < 0
          ? `the slot has a modification time ${Math.round(-age / 1000)} s in the future`
          : `the slot was written ${Math.round(age / 1000)} s ago`;
      throw new SwapRefusedError(
        `${when} (window of ${Math.round(windowMs / 1000)} s): some Claude Code process may be refreshing the credential; try again shortly`,
        SwapRefusalCode.RecentSlotWrite,
      );
    }
  }

  /** Step 2: backs up the slot item and the oauthAccount block into the vault (not into a plain file). */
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
      throw new Error("the readback of the backup in the vault does not match");
    }
    context.journal.backupService = service;
  }

  /** Step 3: returns the outgoing account to the vault, with whatever token is live in the slot now (it may be newer). */
  private async returnOutgoing(context: RunContext): Promise<void> {
    const { backup, fromId, fromHash } = context;
    if (
      backup === undefined ||
      fromId === null ||
      backup.slotCredential === null ||
      backup.oauthAccount === null
    ) {
      throw new Error("slot data needed to return the outgoing account is missing");
    }
    if (!looksLikeClaudeCredential(backup.slotCredential)) {
      throw new Error("the slot credential does not have the expected shape; not returning it to the vault");
    }
    if (tryAccountHash(backup.oauthAccount) !== fromHash) {
      throw new Error("the slot identity changed during the swap");
    }
    if (await this.keepsIndependentCopy(fromId)) return;
    await this.vault.put(fromId, backup.slotCredential, backup.oauthAccount);
  }

  /**
   * The vault copy of this account came from an independent login and the slot still holds the older, shared
   * token: the slot's credential must not replace it (that would hand the shared refresh token back to the vault and
   * undo the independence the owner paid a browser login for).
   */
  private async keepsIndependentCopy(id: AccountId): Promise<boolean> {
    const entry = (await this.stateStore.load()).accounts[id];
    return entry?.vaultIndependent === true;
  }

  /** Step 4: writes the incoming account's credential to the slot. */
  private async writeCredential(context: RunContext): Promise<void> {
    const { target } = context;
    if (target === undefined) {
      throw new Error("incoming account not loaded");
    }
    await this.reconcileOutgoing(context);
    context.touched.credential = true;
    await this.config.keychain.write(this.slotService, this.config.keychainAccount, target.credential);
  }

  /**
   * Last look at the slot before it is overwritten: Claude Code may have refreshed the outgoing account's token
   * between the backup and now. When it did, the newer credential replaces the backup copy and the vault copy of
   * the outgoing account, so neither the restore nor the next swap back goes to a spent refresh token. If the identity
   * changed meanwhile (a switch outside cca), the swap stops instead of overwriting it.
   */
  private async reconcileOutgoing(context: RunContext): Promise<void> {
    const { backup, fromId, fromHash } = context;
    if (backup === undefined || fromId === null || backup.slotCredential === null) {
      return;
    }
    const current = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    if (current === undefined || current === backup.slotCredential) {
      return;
    }
    const snapshot = await readOauthAccount(this.slotJson);
    if (tryAccountHash(snapshot.oauthAccount) !== fromHash) {
      throw new Error("the slot identity changed during the swap");
    }
    if (!looksLikeClaudeCredential(current) || backup.oauthAccount === null) {
      throw new Error("the slot credential changed during the swap and has an unexpected shape");
    }
    context.redactor.add(collectSecrets(current, undefined));
    const encoded = encodeBackupEnvelope(
      current,
      snapshot.oauthAccount,
      snapshot.exists,
      this.config.clock.now(),
    );
    const service = backupService(context.journal.id);
    await this.config.keychain.write(service, this.config.keychainAccount, encoded);
    context.backup = decodeBackupEnvelope(encoded);
    if (await this.keepsIndependentCopy(fromId)) return;
    await this.vault.put(fromId, current, backup.oauthAccount);
  }

  /** Step 5: writes only the oauthAccount key (read, apply, write, atomic rename, read back). */
  private async writeIdentity(context: RunContext): Promise<void> {
    const { target } = context;
    if (target === undefined) {
      throw new Error("incoming account not loaded");
    }
    context.touched.identity = true;
    await replaceOauthAccount(this.slotJson, target.oauthAccount);
  }

  /** Step 6: slot credential and identity belong to the incoming account; the return of the outgoing one is intact. */
  private async verify(context: RunContext): Promise<void> {
    const { target, backup, fromId, toHash } = context;
    if (target === undefined || toHash === null) {
      throw new Error("no data to verify");
    }
    const credential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    if (credential !== target.credential) {
      throw new SlotOverwrittenError("verification: the slot credential is not the incoming account's");
    }
    const identity = (await readOauthAccount(this.slotJson)).oauthAccount;
    if (
      identity === undefined ||
      tryAccountHash(identity) !== toHash ||
      !isDeepStrictEqual(identity, target.oauthAccount)
    ) {
      throw new SlotOverwrittenError(
        "verification: the slot identity is not the incoming account's (hybrid account)",
      );
    }
    if (
      fromId !== null &&
      backup?.slotCredential !== null &&
      backup?.slotCredential !== undefined &&
      !(await this.keepsIndependentCopy(fromId))
    ) {
      const returned = await this.vault.get(fromId);
      if (returned.credential !== backup.slotCredential) {
        throw new Error("verification: the return of the outgoing account to the vault does not match");
      }
    }
  }

  /** Step 7: new state, closing journal entry and cleanup of old backups. */
  private async commit(context: RunContext, to: AccountId): Promise<void> {
    const now = this.config.clock.now().toISOString();
    const state = await this.stateStore.load();
    context.previousState = state;
    const accounts = { ...state.accounts };
    const incoming = accounts[to];
    if (incoming === undefined) {
      throw new Error("incoming account disappeared from the state");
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
    accounts[to] = {
      ...incoming,
      state: VaultState.Active,
      vaultObsolete: true,
      vaultIndependent: false,
      updatedAt: now,
    };
    await this.stateStore.save({
      ...state,
      activeAccountId: to,
      accounts,
      lastSwap: { journalId: context.journal.id, finishedAt: this.config.clock.now().toISOString() },
    });
    // The swap is done once the state is saved: cleaning up old backups must never undo it.
    try {
      await this.pruneBackups(context.journal.id);
    } catch (error) {
      context.warnings.push(
        `the swap succeeded but could not prune old backups: ${context.redactor.apply(errorMessage(error))}`,
      );
    }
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

  /** Automatic restore after a failure: only undoes what the swap actually touched. */
  private async rollback(context: RunContext): Promise<void> {
    if (context.previousState !== undefined) {
      await this.stateStore.save(context.previousState);
    }
    if (!context.touched.credential && !context.touched.identity) {
      return;
    }
    if (context.backup === undefined) {
      throw new Error("there is no in-memory backup to restore from");
    }
    if (context.touched.credential) {
      await this.adoptNewerOutgoing(context);
    }
    await this.applyBackup(context.backup, context.touched);
  }

  /**
   * Before the backup is restored: if another process left a valid credential in the slot that is neither the
   * incoming account's nor the backup's, it is a newer token of the outgoing account (Claude Code refreshed it after
   * the backup). Restoring the older backup over it would spend the refresh token and log the account out, so that
   * credential becomes the backup (and the vault copy of the outgoing account) and the restore puts it back
   * together with the original identity.
   */
  private async adoptNewerOutgoing(context: RunContext): Promise<void> {
    const { backup, target, fromId } = context;
    if (backup === undefined || backup.slotCredential === null || backup.oauthAccount === null) {
      return;
    }
    const current = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
    if (
      current === undefined ||
      current === backup.slotCredential ||
      current === target?.credential ||
      !looksLikeClaudeCredential(current)
    ) {
      return;
    }
    // The incoming account's own refresh token (a damaged copy of the credential written by cca) is not an
    // outgoing token: only a refresh token that is not the incoming account's can belong to the outgoing one.
    const incomingRefresh = target === undefined ? undefined : refreshTokenOf(target.credential);
    if (incomingRefresh !== undefined && refreshTokenOf(current) === incomingRefresh) {
      return;
    }
    context.redactor.add(collectSecrets(current, undefined));
    const encoded = encodeBackupEnvelope(
      current,
      backup.oauthAccount,
      backup.claudeJsonExisted,
      this.config.clock.now(),
    );
    await this.config.keychain.write(backupService(context.journal.id), this.config.keychainAccount, encoded);
    context.backup = decodeBackupEnvelope(encoded);
    if (fromId !== null && !(await this.keepsIndependentCopy(fromId))) {
      await this.vault.put(fromId, current, backup.oauthAccount);
    }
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
    // Readback: the restore only counts if what is read back matches the backup.
    if (parts.credential) {
      const credential = await this.config.keychain.read(this.slotService, this.config.keychainAccount);
      if ((credential ?? null) !== backup.slotCredential) {
        throw new Error("the slot readback after restoring does not match the backup");
      }
    }
    if (parts.identity) {
      const identity = (await readOauthAccount(this.slotJson)).oauthAccount;
      if (!isDeepStrictEqual(identity ?? null, backup.oauthAccount)) {
        throw new Error("the identity readback after restoring does not match the backup");
      }
    }
  }

  /** After a manual restore: the active account is whichever the slot shows (by hash). */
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
        accounts[id] = {
          ...entry,
          state: VaultState.Parked,
          vaultObsolete: entry.vaultIndependent !== true,
          updatedAt: now,
        };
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

function refusal(
  message: string,
  to: AccountId | null = null,
  code: SwapRefusalCodeName | null = null,
): SwapReport {
  return {
    outcome: SwapOutcome.Refused,
    journalId: null,
    from: null,
    to,
    messages: [message],
    ...(code === null ? {} : { refusalCode: code }),
  };
}
