import { z } from "zod";
import {
  ROUTER_HEALTH_PATH,
  ROUTER_HOST,
  ROUTER_PROBE_TIMEOUT_MS,
  ROUTER_SERVICE_NAME,
} from "./constants.js";

const healthSchema = z.looseObject({
  ok: z.literal(true),
  service: z.literal(ROUTER_SERVICE_NAME),
});

export interface RouterHealth {
  readonly up: boolean;
}

/** Port to ask the router whether it is alive. In tests, a fake of this interface or the real router. */
export interface RouterProbe {
  health(port: number): Promise<RouterHealth>;
}

export const fetchRouterHealth: RouterProbe = {
  async health(port) {
    try {
      const response = await fetch(`http://${ROUTER_HOST}:${port}${ROUTER_HEALTH_PATH}`, {
        signal: AbortSignal.timeout(ROUTER_PROBE_TIMEOUT_MS),
      });
      if (!response.ok) return { up: false };
      return { up: healthSchema.safeParse(await response.json()).success };
    } catch {
      return { up: false };
    }
  },
};
