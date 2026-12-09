/**
 * Lab 3: is the Keychain item name the binary queries the one cca writes?
 *
 * Usage: pnpm tsx docs/lab/swap/lab-keychain-name.ts   (binary via CCA_LAB_CLAUDE_BIN, default: `claude` on the PATH)
 * Verdict: the final line "KEYCHAIN ITEM NAME: true|false" and the exit code.
 *
 * Fake `security` on the PATH, temporary HOME and CLAUDE_CONFIG_DIR, no login and no network. Never touches the real Keychain.
 */

import { probeKeychainServiceNames } from "../../../src/guard/keychain-name-probe.js";
import { LAB_KEYCHAIN_NAME_VERDICT_PREFIX, labClaudeBinary } from "../../../src/guard/lab-contract.js";

async function main(): Promise<void> {
  const result = await probeKeychainServiceNames(labClaudeBinary(process.env));
  console.log(`name expected by cca: ${result.expected}`);
  console.log(`names queried by the binary: ${result.observed.join(" | ") || "(none)"}`);
  console.log(`${LAB_KEYCHAIN_NAME_VERDICT_PREFIX}${result.ok}`);
  process.exitCode = result.ok ? 0 : 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
