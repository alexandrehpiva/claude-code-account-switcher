import { z } from "zod";
import type { ClockPort } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";

/** Sessions kept at most; the oldest are dropped first. */
export const STALLED_MAX_SESSIONS = 50;
/** A stalled session older than this is forgotten (the limit it hit has long passed). */
export const STALLED_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * One Claude Code session that a hook saw stop on an error such as a usage limit. Only identifiers, a folder, a
 * path, a pid, an account id and times: never conversation content, a token or an email.
 */
const stalledSessionSchema = z.strictObject({
  sessionId: z.string().min(1),
  /** Working folder of the session; null when the event did not say. Without it the session is never resumed. */
  cwd: z.string().min(1).nullable(),
  transcriptPath: z.string().min(1).nullable(),
  /** Pid of the `claude` process that owned the session; null when unknown. */
  pid: z.number().int().positive().nullable(),
  /** Account active in the slot when the session stopped; null when it could not be read. */
  accountId: z.string().min(1).nullable(),
  at: z.iso.datetime({ offset: true }),
  /** Short error kind from the event (for example `rate_limit`); null when absent. */
  errorType: z.string().min(1).nullable().default(null),
  /** When the session was woken (notified or resumed); null = still waiting. */
  wokenAt: z.iso.datetime({ offset: true }).nullable().default(null),
});
export type StalledSession = z.infer<typeof stalledSessionSchema>;

const fileSchema = z.object({ version: z.literal(1), sessions: z.array(z.unknown()) });

export type NewStalledSession = Omit<StalledSession, "wokenAt" | "errorType"> & {
  readonly errorType?: string | null;
};

/**
 * `stalled-sessions.json` (0600, atomic write, read-modify-write under a file lock). Best effort by design: a
 * missing, empty or damaged file reads as "no sessions", and entries that do not parse are dropped.
 */
export class StalledSessionStore {
  constructor(
    private readonly file: string,
    private readonly clock: ClockPort,
  ) {}

  /** Sessions still inside the 24 h window, newest first. */
  async list(): Promise<StalledSession[]> {
    return this.fresh(await this.read());
  }

  /** Records a session (replacing an older entry of the same id), keeping at most `STALLED_MAX_SESSIONS`. */
  async record(entry: NewStalledSession): Promise<void> {
    await withFileLock(this.file, async () => {
      const others = (await this.read()).filter((session) => session.sessionId !== entry.sessionId);
      const next = stalledSessionSchema.parse({ ...entry, wokenAt: null });
      await this.write([next, ...this.fresh(others)]);
    });
  }

  /** Marks sessions as woken so they are not woken again. */
  async markWoken(sessionIds: readonly string[]): Promise<void> {
    if (sessionIds.length === 0) return;
    await withFileLock(this.file, async () => {
      const at = this.clock.now().toISOString();
      const sessions = (await this.read()).map((session) =>
        sessionIds.includes(session.sessionId) ? { ...session, wokenAt: at } : session,
      );
      await this.write(sessions);
    });
  }

  async clear(): Promise<number> {
    return withFileLock(this.file, async () => {
      const count = (await this.read()).length;
      await this.write([]);
      return count;
    });
  }

  private async read(): Promise<StalledSession[]> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      return []; // damaged JSON: the next write replaces it
    }
    const parsed = fileSchema.safeParse(raw);
    if (!parsed.success) return [];
    return parsed.data.sessions.flatMap((item) => {
      const session = stalledSessionSchema.safeParse(item);
      return session.success ? [session.data] : [];
    });
  }

  private fresh(sessions: readonly StalledSession[]): StalledSession[] {
    const limit = this.clock.now().getTime() - STALLED_TTL_MS;
    return sessions
      .filter((session) => Date.parse(session.at) >= limit)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, STALLED_MAX_SESSIONS);
  }

  private async write(sessions: readonly StalledSession[]): Promise<void> {
    await writeJsonAtomic(this.file, { version: 1, sessions: this.fresh(sessions) });
  }
}
