import { type CcaEnv, keychainBackendName, resolvePaths } from "../core/paths.js";
import { FileKeychain } from "./file-keychain.js";
import type { KeychainWithModificationTime } from "./port.js";
import { SecurityCliKeychain } from "./security-cli-keychain.js";

export type KeychainBackend = "keychain" | "file";

export interface KeychainSelection {
  readonly backend: KeychainBackend;
  readonly keychain: KeychainWithModificationTime;
}

/** Escolhe o backend pelas variáveis do cca (CCA_KEYCHAIN_BACKEND). O padrão é o Keychain real. */
export function createKeychain(env?: CcaEnv): KeychainSelection {
  const backend = keychainBackendName(env);
  if (backend === "file") {
    return { backend, keychain: new FileKeychain(resolvePaths(env).labKeychainDir) };
  }
  return { backend, keychain: new SecurityCliKeychain() };
}
