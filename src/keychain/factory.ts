import { type CcaEnv, keychainBackendName, resolvePaths } from "../core/paths.js";
import { Platform, type PlatformName, platformOf } from "../core/platform.js";
import { SLOT_SERVICE } from "../core/slot-service.js";
import { CredentialsFileKeychain } from "./credentials-file-keychain.js";
import { FileKeychain } from "./file-keychain.js";
import type { KeychainWithModificationTime } from "./port.js";
import { SecurityCliKeychain } from "./security-cli-keychain.js";

/** `keychain` = the macOS Keychain; `credentials-file` = Claude Code's own login files on Linux; `file` = the lab sandbox. */
export type KeychainBackend = "keychain" | "credentials-file" | "file";

export interface KeychainSelection {
  readonly backend: KeychainBackend;
  readonly keychain: KeychainWithModificationTime;
}

/**
 * Picks the backend from cca's environment variables (`CCA_KEYCHAIN_BACKEND=file` is the fictional sandbox) and, for
 * the real login store, from the platform: the Keychain on macOS, the credentials files on Linux and WSL2.
 */
export function createKeychain(env?: CcaEnv, platform: PlatformName = platformOf()): KeychainSelection {
  const paths = resolvePaths(env);
  if (keychainBackendName(env) === "file") {
    return { backend: "file", keychain: new FileKeychain(paths.labKeychainDir) };
  }
  if (platform === Platform.Linux) {
    return {
      backend: "credentials-file",
      keychain: new CredentialsFileKeychain({
        slotService: SLOT_SERVICE,
        slotFile: paths.slotCredentialsFile,
        vaultDir: paths.vaultDir,
      }),
    };
  }
  return { backend: "keychain", keychain: new SecurityCliKeychain() };
}
