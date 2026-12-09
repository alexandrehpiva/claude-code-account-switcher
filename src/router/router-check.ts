import type { CcaPaths } from "../core/paths.js";
import { RouterConfigStore } from "./router-config.js";
import type { RouterProbe } from "./router-probe.js";
import { RouterSettings } from "./router-settings.js";

export interface RouterCheckResult {
  readonly at: string;
  readonly ok: boolean;
  /** Short text, no secret. */
  readonly detail: string;
}

/**
 * Router check for the guard: it only runs when the router is installed in settings. It is informational: it NEVER
 * pauses the swap of Claude accounts. A router that is down breaks the start of every new session, so it shows in
 * `cca guard status` and in the guard's log. Returns null when it is not installed.
 */
export async function checkRouter(
  paths: CcaPaths,
  probe: RouterProbe,
  now: Date,
): Promise<RouterCheckResult | null> {
  const status = await new RouterSettings(paths).status();
  if (!status.installed) return null;
  const at = now.toISOString();
  const { port } = await new RouterConfigStore(paths.routerConfigFile).load();
  const health = await probe.health(port);
  if (!health.up) {
    return {
      at,
      ok: false,
      detail: `router is down on port ${port}: new Claude Code sessions cannot connect (run cca router start)`,
    };
  }
  if (!status.baseUrlInPlace) {
    return {
      at,
      ok: true,
      detail: `up on port ${port}; settings.json no longer points to it (it was edited by hand)`,
    };
  }
  return { at, ok: true, detail: `up on port ${port}` };
}
