import { readFile } from "node:fs/promises";
import { z } from "zod";
import type { AccountId, AccountRecord } from "../core/types.js";
import { LauncherError } from "./errors.js";
import type { AccountDirectory } from "./ports.js";

const accountSchema = z.object({
  id: z.string(),
  label: z.string(),
  configDir: z.string().nullable(),
  accountHash: z.string().nullable(),
  orgName: z.string().nullable(),
  orgType: z.string().nullable(),
  plan: z.string().nullable(),
  emailMasked: z.string().nullable(),
  hasExtraUsage: z.boolean().nullable(),
  class: z.enum(["work", "personal"]),
  vaulted: z.boolean(),
});

const registrySchema = z.object({ version: z.literal(1), accounts: z.array(accountSchema) });

/**
 * Read-only reader of `accounts.json` (the `Registry` contract from core/types), without the vault state. The default
 * directory is `IntegratedAccountDirectory` (src/integration), which also understands the dynamic slot. This one is a
 * simple reader; it writes nothing and never touches ~/.claude.json.
 */
export class FileAccountDirectory implements AccountDirectory {
  constructor(private readonly registryFile: string) {}

  async get(id: AccountId): Promise<AccountRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.registryFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const parsed = registrySchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      throw new LauncherError(`The account registry (${this.registryFile}) is invalid.`);
    }
    return parsed.data.accounts.find((account) => account.id === id);
  }
}
