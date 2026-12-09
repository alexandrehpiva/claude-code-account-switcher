import type { KeychainPort } from "../core/types.js";

/**
 * Local extension of the vault port (types.ts stays untouched): the item's last modification time,
 * used by swap to refuse touching the slot while a Claude Code process is writing to it.
 */
export interface KeychainWithModificationTime extends KeychainPort {
  /** undefined = item does not exist or the time could not be obtained. */
  modifiedAt(service: string, account: string): Promise<Date | undefined>;
}

export function hasModificationTime(keychain: KeychainPort): keychain is KeychainWithModificationTime {
  return typeof (keychain as Partial<KeychainWithModificationTime>).modifiedAt === "function";
}
