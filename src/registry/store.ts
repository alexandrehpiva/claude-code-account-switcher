import type { AccountRecord } from "../core/types.js";
import { readJsonIfExists, withFileLock, writeJsonAtomic } from "./atomic-file.js";
import { groupDuplicates } from "./duplicates.js";
import { type RegistryFile, registryFileSchema } from "./schema.js";
import { UserFacingError } from "./user-error.js";

/** Erro com texto pronto para o dono. Nunca carrega o conteúdo do arquivo. */
export class RegistryError extends UserFacingError {}

export const EMPTY_REGISTRY: RegistryFile = { version: 1, accounts: [] };

export class RegistryStore {
  constructor(private readonly file: string) {}

  /** Arquivo ausente = registro vazio. Arquivo inválido = erro que cita só o campo, não o valor. */
  async load(): Promise<RegistryFile> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new RegistryError("O accounts.json não é um JSON válido. Não mexi nele.");
    }
    if (raw === undefined) return EMPTY_REGISTRY;
    const parsed = registryFileSchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(raiz)")
        .join(", ");
      throw new RegistryError(`O accounts.json tem formato inesperado (campos: ${where}). Não mexi nele.`);
    }
    return parsed.data;
  }

  /** Grava as contas marcando os grupos duplicados. Escrita atômica, modo 0600. */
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
