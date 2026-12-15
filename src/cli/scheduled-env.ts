import { BURN_EXPIRING_ENV } from "../auto/auto-config.js";
import { AUTO_MODE_ENV } from "../auto/balance-decision.js";
import { OS_CHANNEL_ENV } from "../notify/os-real.js";

/** The `cca` variables a scheduled job receives: launchd and systemd do not inherit the shell that installed them. */
export const SCHEDULED_ENV_KEYS = [
  "CCA_HOME",
  "CCA_USER_HOME",
  "CCA_KEYCHAIN_BACKEND",
  "CCA_LAB_KEYCHAIN_DIR",
  BURN_EXPIRING_ENV,
  AUTO_MODE_ENV,
  OS_CHANNEL_ENV,
] as const;

/** Only the variables that were set, so an install without them writes the same unit as before. */
export function scheduledEnv(env: object): Record<string, string> {
  const source = env as Readonly<Record<string, string | undefined>>;
  const forwarded: Record<string, string> = {};
  for (const key of SCHEDULED_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) forwarded[key] = value;
  }
  return forwarded;
}
