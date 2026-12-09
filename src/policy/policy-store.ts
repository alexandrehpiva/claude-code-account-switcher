import { readJsonIfExists, withFileLock, writeJsonAtomic } from "../registry/atomic-file.js";
import { UserFacingError } from "../registry/user-error.js";
import { type Policy, PROPOSED_POLICY, policySchema } from "./schema.js";

export class PolicyError extends UserFacingError {}

export interface LoadedPolicy {
  readonly policy: Policy;
  /** true = não há policy.json; está valendo a proposta padrão, ainda não confirmada pelo dono. */
  readonly isProposal: boolean;
}

export class PolicyStore {
  constructor(private readonly file: string) {}

  async load(): Promise<LoadedPolicy> {
    let raw: unknown;
    try {
      raw = await readJsonIfExists(this.file);
    } catch {
      throw new PolicyError("O policy.json não é um JSON válido. Não mexi nele.");
    }
    if (raw === undefined) return { policy: PROPOSED_POLICY, isProposal: true };
    const parsed = policySchema.safeParse(raw);
    if (!parsed.success) {
      const where = parsed.error.issues
        .slice(0, 3)
        .map((issue) => issue.path.join(".") || "(raiz)")
        .join(", ");
      throw new PolicyError(`O policy.json tem formato inesperado (campos: ${where}). Não mexi nele.`);
    }
    return { policy: parsed.data, isProposal: false };
  }

  /**
   * Grava a política. Devolve false (sem tocar em nada) se o arquivo já existe e `force` não foi pedido.
   * A checagem e a gravação acontecem sob a mesma trava de arquivo.
   */
  async init(policy: Policy, force: boolean): Promise<boolean> {
    return withFileLock(this.file, async () => {
      if (!force && (await readJsonIfExists(this.file).catch(() => ({}))) !== undefined) return false;
      await writeJsonAtomic(this.file, policy);
      return true;
    });
  }
}
