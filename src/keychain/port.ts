import type { KeychainPort } from "../core/types.js";

/**
 * Extensão local da porta de cofre (types.ts fica intacto): data da última modificação do item,
 * usada pela troca para recusar mexer no slot enquanto um processo do Claude Code o está escrevendo.
 */
export interface KeychainWithModificationTime extends KeychainPort {
  /** undefined = item inexistente ou data não obtida. */
  modifiedAt(service: string, account: string): Promise<Date | undefined>;
}

export function hasModificationTime(keychain: KeychainPort): keychain is KeychainWithModificationTime {
  return typeof (keychain as Partial<KeychainWithModificationTime>).modifiedAt === "function";
}
