import { appendFile, chmod, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import type { RouterReason, RouterRoute } from "./constants.js";

/** One router decision. Time, route, reason and path only: never headers, bodies or tokens. */
export interface RouterDecisionEvent {
  readonly at: string;
  readonly route: RouterRoute;
  readonly reason: RouterReason;
  readonly path: string;
  /** HTTP status returned to the client, when already known. */
  readonly status?: number;
  /** Short note without secrets (account id, journal id, wait in ms). */
  readonly detail?: string;
}

/** `router.log`: JSONL, append-only, 0600. A write failure never takes a request down. */
export class RouterLog {
  constructor(private readonly file: string) {}

  async append(event: RouterDecisionEvent): Promise<void> {
    try {
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      await appendFile(this.file, `${JSON.stringify(event)}\n`, { mode: 0o600 });
      await chmod(this.file, 0o600);
    } catch {
      // The log is observation only: losing a line is better than failing the user's request.
    }
  }
}

export const routerStateSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int(),
  port: z.number().int(),
  startedAt: z.iso.datetime({ offset: true }),
  lastDecision: z
    .strictObject({
      at: z.iso.datetime({ offset: true }),
      route: z.string(),
      reason: z.string(),
      path: z.string(),
    })
    .nullable(),
});
export type RouterState = z.infer<typeof routerStateSchema>;

/** `router-state.json`: what `cca router status` shows. Serialized, atomic writes (0600). */
export class RouterStateFile {
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  write(state: RouterState): Promise<void> {
    this.chain = this.chain.then(() => writeJsonAtomic(this.file, state)).catch(() => undefined);
    return this.chain;
  }

  /** Missing or unreadable = null (status says there is no state). */
  async read(): Promise<RouterState | null> {
    try {
      const parsed = routerStateSchema.safeParse(await readJsonIfExists(this.file));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
