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
 * Leitura somente leitura do `accounts.json` (contrato `Registry` de core/types), sem o estado do cofre. Foi a
 * ligação provisória da onda 2; desde a onda 4 o padrão é `IntegratedAccountDirectory` (src/integration), que também
 * entende o slot dinâmico. Mantida (e testada) como leitor simples; não escreve nada nem toca em ~/.claude.json.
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
      throw new LauncherError(`O registro de contas (${this.registryFile}) está inválido.`);
    }
    return parsed.data.accounts.find((account) => account.id === id);
  }
}
