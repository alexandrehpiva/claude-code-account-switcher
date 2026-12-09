import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CcaPaths } from "../core/paths.js";
import type { AccountId, ClockPort, KeychainPort } from "../core/types.js";
import { readOauthAccount } from "./claude-json.js";
import {
  BACKUP_SERVICE_PREFIX,
  SLOT_SERVICE,
  SourceKind,
  type SourceKindName,
  VAULT_SERVICE_PREFIX,
  VaultState,
} from "./constants.js";
import {
  decodeVaultEnvelope,
  encodeVaultEnvelope,
  looksLikeClaudeCredential,
  type VaultEnvelope,
} from "./envelope.js";
import { SwapRefusedError } from "./errors.js";
import { accountHashOf, folderCredentialService, type OAuthAccount } from "./identity.js";
import { collectSecrets, Redactor } from "./redaction.js";
import type { AccountVaultState, SwapState, SwapStateStore } from "./state-store.js";

const ID_EXTRA_CHARACTERS = "-_";

/** Texto da recusa de importar de uma pasta que continua viva em outro lugar. */
export const SHARED_OWNER_REFUSAL =
  'importar de uma pasta deixaria o mesmo token de renovação vivo em dois lugares (a pasta e o cofre); a primeira renovação de um lado invalida o outro e força novo login. Recomendado: "cca vault login <id>", que faz um login independente. Só use --allow-shared-owner se a pasta de origem nunca mais for usada. Nada foi copiado';

/** Id de conta: minúsculas, dígitos, `-` e `_` (sem ponto: nunca colide com `claude-accounts.backup.*`). */
export function assertValidAccountId(id: AccountId): void {
  let valid = id.length > 0 && id.length <= 40;
  for (const character of id) {
    const isLower = character >= "a" && character <= "z";
    const isDigit = character >= "0" && character <= "9";
    if (!isLower && !isDigit && !ID_EXTRA_CHARACTERS.includes(character)) {
      valid = false;
    }
  }
  if (!valid) {
    throw new SwapRefusedError(
      "id de conta inválido: use minúsculas, dígitos, '-' e '_' (até 40 caracteres)",
    );
  }
}

export function vaultService(id: AccountId): string {
  return `${VAULT_SERVICE_PREFIX}${id}`;
}

export function backupService(journalId: string): string {
  return `${BACKUP_SERVICE_PREFIX}${journalId}`;
}

export type ImportSource =
  | { kind: typeof SourceKind.Slot }
  | { kind: typeof SourceKind.Folder; path: string };

export interface VaultDeps {
  readonly paths: CcaPaths;
  readonly keychain: KeychainPort;
  readonly keychainAccount: string;
  readonly clock: ClockPort;
  readonly stateStore: SwapStateStore;
  readonly slotService?: string;
  readonly slotClaudeJson?: string;
}

export interface ImportOptions {
  /**
   * Aceita importar de uma pasta de outro dono vivo (ex.: pasta do assistente). Por padrão recusa: copiar a
   * credencial deixa o mesmo token de renovação em dois lugares vivos, e a primeira renovação invalida o outro.
   */
  readonly allowSharedOwner?: boolean;
}

export interface ImportResult {
  readonly id: AccountId;
  readonly accountHash: string;
  readonly source: SourceKindName;
  readonly warnings: readonly string[];
}

/** Cofre próprio: itens `claude-accounts.<id>` com credencial + identidade da mesma conta. */
export class Vault {
  constructor(private readonly deps: VaultDeps) {}

  loadState(): Promise<SwapState> {
    return this.deps.stateStore.load();
  }

  async has(id: AccountId): Promise<boolean> {
    return this.deps.keychain.exists(vaultService(id), this.deps.keychainAccount);
  }

  async get(id: AccountId): Promise<VaultEnvelope> {
    const text = await this.deps.keychain.read(vaultService(id), this.deps.keychainAccount);
    if (text === undefined) {
      throw new SwapRefusedError(
        `a conta ${id} não está no cofre; rode "cca vault import ${id} --from <pasta|slot>"`,
      );
    }
    try {
      return decodeVaultEnvelope(text);
    } catch {
      throw new SwapRefusedError(`o item do cofre da conta ${id} está num formato que não reconheço`);
    }
  }

  async put(id: AccountId, credential: string, oauthAccount: OAuthAccount): Promise<void> {
    const encoded = encodeVaultEnvelope(credential, oauthAccount, this.deps.clock.now());
    await this.deps.keychain.write(vaultService(id), this.deps.keychainAccount, encoded);
    const stored = await this.deps.keychain.read(vaultService(id), this.deps.keychainAccount);
    if (stored !== encoded) {
      throw new Error(`a releitura do item do cofre da conta ${id} não confere`);
    }
  }

  /**
   * Copia a credencial atual de uma conta para o cofre. Lê o item de origem: é comando do dono, nunca de teste
   * contra o Keychain real. Importar do slot deixa a conta viva no slot (cópia do cofre = backup obsoleto);
   * importar de pasta deixa a conta viva nos dois lugares (aviso de dono duplicado).
   */
  async import(
    id: AccountId,
    source: ImportSource,
    label: string | null,
    options: ImportOptions = {},
  ): Promise<ImportResult> {
    assertValidAccountId(id);
    if (source.kind === SourceKind.Folder && options.allowSharedOwner !== true) {
      throw new SwapRefusedError(SHARED_OWNER_REFUSAL);
    }
    const configDir = source.kind === SourceKind.Slot ? null : source.path;
    const service = folderCredentialService(this.deps.slotService ?? SLOT_SERVICE, configDir);
    const jsonPath =
      source.kind === SourceKind.Slot
        ? (this.deps.slotClaudeJson ?? this.deps.paths.defaultClaudeJson)
        : join(source.path, ".claude.json");

    let credential = await this.deps.keychain.read(service, this.deps.keychainAccount);
    if (credential === undefined && source.kind === SourceKind.Folder) {
      credential = await readCredentialsFile(join(source.path, CREDENTIALS_FILE_NAME));
    }
    if (credential === undefined) {
      throw new SwapRefusedError("não achei credencial na origem informada; nada foi copiado");
    }
    if (!looksLikeClaudeCredential(credential)) {
      throw new SwapRefusedError(
        "o item da origem não tem a forma de uma credencial do Claude Code; nada foi copiado",
      );
    }
    const identity = (await readOauthAccount(jsonPath)).oauthAccount;
    if (identity === undefined) {
      throw new SwapRefusedError("a origem não tem oauthAccount (sem login); nada foi copiado");
    }
    const hash = accountHashOf(identity);

    const state = await this.deps.stateStore.load();
    const duplicate = Object.entries(state.accounts).find(
      ([otherId, entry]) => entry.accountHash === hash && otherId !== id,
    );
    if (duplicate !== undefined) {
      throw new SwapRefusedError(
        `esta conta real já está no cofre como ${duplicate[0]}; uma conta tem um id só (um dono vivo por conta)`,
      );
    }

    await this.put(id, credential, identity);
    const warnings: string[] = [];
    const now = this.deps.clock.now().toISOString();
    const entry: AccountVaultState = {
      state: source.kind === SourceKind.Slot ? VaultState.Active : VaultState.Parked,
      accountHash: hash,
      vaultObsolete: source.kind === SourceKind.Slot,
      label,
      source: source.kind,
      sourceFolder: source.kind === SourceKind.Folder ? source.path : null,
      updatedAt: now,
    };
    const next: SwapState = { ...state, accounts: { ...state.accounts, [id]: entry } };
    if (source.kind === SourceKind.Slot) {
      const previous = state.activeAccountId;
      if (previous !== null && previous !== id && next.accounts[previous] !== undefined) {
        warnings.push(
          `a conta ${previous} estava marcada como ativa e foi substituída fora do cca; a cópia dela no cofre pode estar velha`,
        );
        next.accounts[previous] = {
          ...(next.accounts[previous] as AccountVaultState),
          state: VaultState.Parked,
          vaultObsolete: true,
          updatedAt: now,
        };
      }
      next.activeAccountId = id;
    } else {
      warnings.push(
        "a pasta de origem continua com a mesma credencial: use a conta só num lugar por vez (um dono vivo por conta), senão a renovação de um lado invalida o outro",
      );
    }
    await this.deps.stateStore.save(next);

    const redactor = new Redactor();
    redactor.add(collectSecrets(credential, identity));
    return {
      id,
      accountHash: hash,
      source: source.kind,
      warnings: warnings.map((text) => redactor.apply(text)),
    };
  }

  /**
   * Guarda no cofre uma credencial obtida por login independente (`cca vault login`): token de renovação próprio,
   * sem dono compartilhado. A conta entra como guardada (`parked`). Reaproveitar um id exige `replace` e a mesma
   * conta real; a mesma conta real sob outro id é recusada (um id por conta).
   */
  async recordLogin(
    id: AccountId,
    credential: string,
    identity: OAuthAccount,
    label: string | null,
    replace: boolean,
  ): Promise<ImportResult> {
    assertValidAccountId(id);
    if (!looksLikeClaudeCredential(credential)) {
      throw new SwapRefusedError(
        "o login não produziu uma credencial com a forma esperada do Claude Code; nada foi guardado",
      );
    }
    const hash = accountHashOf(identity);
    const state = await this.deps.stateStore.load();
    const existing = state.accounts[id];
    if (existing !== undefined && !replace) {
      throw new SwapRefusedError(
        `a conta ${id} já está no cofre; para refazer o login dela use --replace (o login novo substitui a cópia do cofre)`,
      );
    }
    if (existing !== undefined && existing.accountHash !== hash) {
      throw new SwapRefusedError(
        `o login feito é de outra conta real; o id ${id} já pertence a outra conta. Nada foi guardado`,
      );
    }
    const duplicate = Object.entries(state.accounts).find(
      ([otherId, entry]) => entry.accountHash === hash && otherId !== id,
    );
    if (duplicate !== undefined) {
      throw new SwapRefusedError(
        `esta conta real já está no cofre como ${duplicate[0]}; uma conta tem um id só (um dono vivo por conta)`,
      );
    }
    await this.put(id, credential, identity);
    const now = this.deps.clock.now().toISOString();
    const isActive = existing?.state === VaultState.Active && state.activeAccountId === id;
    const entry: AccountVaultState = {
      // Conta que está viva no slot continua ativa: o login novo é só a cópia do cofre, ainda assim só backup.
      state: isActive ? VaultState.Active : VaultState.Parked,
      accountHash: hash,
      vaultObsolete: isActive,
      label: label ?? existing?.label ?? null,
      source: SourceKind.Login,
      sourceFolder: null,
      updatedAt: now,
    };
    await this.deps.stateStore.save({ ...state, accounts: { ...state.accounts, [id]: entry } });
    return { id, accountHash: hash, source: SourceKind.Login, warnings: [] };
  }
}

export const CREDENTIALS_FILE_NAME = ".credentials.json";

export async function readCredentialsFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}
