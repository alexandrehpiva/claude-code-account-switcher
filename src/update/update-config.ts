import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { readJsonIfExists, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";

/** Where releases are looked up when nothing else says so (a fork installs from its own checkout, see `resolveRepository`). */
export const DEFAULT_REPOSITORY = "https://github.com/alexandrehpiva/claude-code-account-switcher.git";
export const DEFAULT_CHECK_INTERVAL_HOURS = 24;
const MAX_CHECK_INTERVAL_HOURS = 24 * 30;
const MAX_REPOSITORY_LENGTH = 500;
const SCP_LIKE = /^[\w.-]+@[\w.-]+:\S+$/;
const FIRST_PRINTABLE = 0x21;
const DELETE = 0x7f;

/** Whitespace or a control character anywhere (they would split or confuse a command line). */
function hasSpaceOrControl(text: string): boolean {
  return [...text].some((char) => {
    const code = char.charCodeAt(0);
    return code < FIRST_PRINTABLE || code === DELETE || char.trim() === "";
  });
}

/**
 * Is `text` an address `git ls-remote` may be given? Only HTTPS, SSH, `file://`, `user@host:path` and absolute local
 * paths. A leading dash (an option), whitespace and `::` (the `ext::` command transport) are refused.
 */
export function isAcceptableRepository(text: string): boolean {
  if (text.length === 0 || text.length > MAX_REPOSITORY_LENGTH) return false;
  if (text.startsWith("-") || text.includes("::") || hasSpaceOrControl(text)) return false;
  return (
    text.startsWith("https://") ||
    text.startsWith("ssh://") ||
    text.startsWith("file://") ||
    SCP_LIKE.test(text) ||
    isAbsolute(text)
  );
}

export const updateConfigSchema = z.object({
  version: z.literal(1).default(1),
  /** false = no check unless `--force`. */
  enabled: z.boolean().default(true),
  /** Repository to look for releases in; null = the checkout's own `origin`, else the public repository. */
  repository: z
    .string()
    .refine(isAcceptableRepository, { message: "not an address git can be given safely" })
    .nullable()
    .default(null),
  /** Shortest time between two network checks. */
  checkIntervalHours: z.number().min(1).max(MAX_CHECK_INTERVAL_HOURS).default(DEFAULT_CHECK_INTERVAL_HOURS),
});
export type UpdateConfig = z.infer<typeof updateConfigSchema>;

export function defaultUpdateConfig(): UpdateConfig {
  return updateConfigSchema.parse({});
}

export function updateConfigFile(home: string): string {
  return join(home, "update.json");
}

/** `update.json` (0600, atomic write). A missing file means the defaults. */
export class UpdateConfigStore {
  constructor(private readonly file: string) {}

  async load(): Promise<UpdateConfig> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new UserFacingError("update.json is not valid JSON. I did not touch it.");
    }
    if (raw === undefined) return defaultUpdateConfig();
    const parsed = updateConfigSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues.map((issue) => issue.path.join(".") || "(root)").join(", ");
      throw new UserFacingError(
        `update.json has an unexpected format (fields: ${where}). I did not touch it.`,
      );
    }
    return parsed.data;
  }

  async save(config: UpdateConfig): Promise<void> {
    await writeJsonAtomic(this.file, updateConfigSchema.parse(config));
  }
}
