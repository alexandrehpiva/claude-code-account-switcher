import { z } from "zod";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { ROUTER_DEFAULT_PORT } from "./constants.js";

const MAX_PORT = 65_535;

/** `router.json`: the port only. No secret. The Anthropic destination is fixed in the code, not configurable. */
export const routerConfigSchema = z.strictObject({
  version: z.literal(1),
  port: z.number().int().min(1).max(MAX_PORT),
});
export type RouterConfig = z.infer<typeof routerConfigSchema>;

export class RouterConfigError extends UserFacingError {}

export function defaultRouterConfig(): RouterConfig {
  return { version: 1, port: ROUTER_DEFAULT_PORT };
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
