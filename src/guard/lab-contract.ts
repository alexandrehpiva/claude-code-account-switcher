/**
 * Contract between the guard (`cca guard check`) and the labs in `src/guard/lab/`: the binary under test comes
 * through an environment variable and the verdict is printed as one fixed line (a program marker, not natural
 * language) plus the exit code. The labs use fictional accounts and a local server: no real account, no LLM.
 */

/** Path of the `claude` binary the lab must run. Absent = the `claude` on the PATH. */
export const LAB_CLAUDE_BIN_ENV = "CCA_LAB_CLAUDE_BIN";

/** Final line of lab 1 (`claude auth status` coherent after each swap). */
export const LAB_AUTH_VERDICT_OK = "ALL COHERENT: true";

/** Final line of lab 2 (a live process re-reads the swapped credential). */
export const LAB_LIVE_VERDICT_PREFIX = "SWAP SEEN BY LIVE PROCESS: ";
export const LAB_LIVE_VERDICT_OK = `${LAB_LIVE_VERDICT_PREFIX}true`;

/** Final line of lab 3 (the binary queries the Keychain item name that cca writes). */
export const LAB_KEYCHAIN_NAME_VERDICT_PREFIX = "KEYCHAIN ITEM NAME: ";
export const LAB_KEYCHAIN_NAME_VERDICT_OK = `${LAB_KEYCHAIN_NAME_VERDICT_PREFIX}true`;

export function labClaudeBinary(env: Readonly<Record<string, string | undefined>>): string {
  const value = env[LAB_CLAUDE_BIN_ENV];
  return value === undefined || value === "" ? "claude" : value;
}
