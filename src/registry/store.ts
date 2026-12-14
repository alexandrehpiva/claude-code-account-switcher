import { ErrorCode } from "../core/error-codes.js";
import type { AccountRecord } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "./atomic-file.js";
import { groupDuplicates } from "./duplicates.js";
import { type RegistryFile, registryFileSchema } from "./schema.js";
import { UserFacingError } from "./user-error.js";

/** Error with a message ready for the user. Never carries the file contents. */
export class RegistryError extends UserFacingError {}

export const EMPTY_REGISTRY: RegistryFile = { version: 1, accounts: [] };

export class RegistryStore {
  constructor(private readonly file: string) {}

  /** Missing file = empty registry. Invalid file = an error that names only the field, not the value. */
  async load(): Promise<RegistryFile> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new RegistryError(
        "accounts.json is not valid JSON. It was left untouched.",
        ErrorCode.ConfigInvalid,
      );
    }
    if (raw === undefined) return EMPTY_REGISTRY;
    const parsed = registryFileSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(root)")
        .join(", ");
      throw new RegistryError(
        `accounts.json has an unexpected format (fields: ${where}). It was left untouched.`,
        ErrorCode.ConfigInvalid,
      );
    }
    return parsed.data;
  }

  /** Saves the accounts, marking duplicate groups. Atomic write, mode 0600. */
  async save(accounts: readonly AccountRecord[]): Promise<RegistryFile> {
    const duplicateGroups = groupDuplicates(accounts);
    const next: RegistryFile = {
      version: 1,
      accounts,
      ...(duplicateGroups.length > 0 ? { duplicateGroups } : {}),
    };
    await withFileLock(this.file, () => writeJsonAtomic(this.file, next));
    return next;
  }
}
