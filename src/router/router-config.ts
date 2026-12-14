import { z } from "zod";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { ROUTER_DEFAULT_PORT } from "./constants.js";

const MAX_PORT = 65_535;

/** Defaults of the interceptor (see `interceptor.ts`). */
export const INTERCEPTOR_DEFAULTS = {
  enabled: true,
  /** Longest a request waits in the gate for the swap before it is sent anyway (the real 429 reaches the client). */
  maxWaitSeconds: 90,
  /** Gap between two requests released after a swap, so the new account is not hit by a burst. */
  releaseSpacingMs: 150,
  /** Utilization (percent) of the active account at which a swap is requested before the 429 arrives. */
  preventivePercent: 99,
  /** Requests that may wait at once; beyond it they are forwarded straight (fail-open). */
  maxQueued: 256,
} as const;

const interceptorSchema = z.strictObject({
  enabled: z.boolean().default(INTERCEPTOR_DEFAULTS.enabled),
  maxWaitSeconds: z.number().int().min(1).max(600).default(INTERCEPTOR_DEFAULTS.maxWaitSeconds),
  releaseSpacingMs: z.number().int().min(0).max(5000).default(INTERCEPTOR_DEFAULTS.releaseSpacingMs),
  preventivePercent: z.number().min(50).max(100).default(INTERCEPTOR_DEFAULTS.preventivePercent),
  maxQueued: z.number().int().min(1).max(5000).default(INTERCEPTOR_DEFAULTS.maxQueued),
});
export type InterceptorConfig = z.infer<typeof interceptorSchema>;

/** `router.json`: the port and the interceptor knobs. No secret. The Anthropic destination is fixed in the code. */
export const routerConfigSchema = z.strictObject({
  version: z.literal(1),
  port: z.number().int().min(1).max(MAX_PORT),
  interceptor: interceptorSchema.default(() => interceptorSchema.parse({})),
});
export type RouterConfig = z.infer<typeof routerConfigSchema>;

export class RouterConfigError extends UserFacingError {}

export function defaultRouterConfig(): RouterConfig {
  return { version: 1, port: ROUTER_DEFAULT_PORT, interceptor: interceptorSchema.parse({}) };
}

export function parsePort(text: string): number {
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new RouterConfigError(`The port must be an integer between 1 and ${MAX_PORT}.`);
  }
  return port;
}

export class RouterConfigStore {
  constructor(private readonly file: string) {}

  /** Missing file = default. Invalid file = short error (it never silently becomes the default). */
  async load(): Promise<RouterConfig> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new RouterConfigError("router.json is not valid JSON. I did not touch it.");
    }
    if (raw === undefined) return defaultRouterConfig();
    const parsed = routerConfigSchema.safeParse(raw);
    if (!parsed.success)
      throw new RouterConfigError("router.json has an unexpected format. I did not touch it.");
    return parsed.data;
  }

  async update(changes: Partial<Omit<RouterConfig, "version">>): Promise<RouterConfig> {
    return withFileLock(this.file, async () => {
      const next = routerConfigSchema.parse({ ...(await this.load()), ...changes });
      await writeJsonAtomic(this.file, next);
      return next;
    });
  }
}
