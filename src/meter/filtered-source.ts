import type { AccountRecord, UsageSample } from "../core/types.js";
import type { UsageSource } from "./usage-source.js";

/**
 * Envolve uma fonte e a desliga para as contas em que ela daria a resposta errada. Exemplo: o `claude -p /usage`
 * de uma conta sem pasta própria mede o slot padrão, que pode estar com outra conta; para uma conta guardada no
 * cofre essa fonte não vale e a conta fica só com cache e arquivos.
 */
export class FilteredUsageSource implements UsageSource {
  readonly kind: UsageSample["source"];
  readonly spawnsProcess: boolean;

  constructor(
    private readonly inner: UsageSource,
    private readonly appliesTo: (account: AccountRecord) => boolean,
  ) {
    this.kind = inner.kind;
    this.spawnsProcess = inner.spawnsProcess;
  }

  async read(account: AccountRecord): Promise<UsageSample | null> {
    return this.appliesTo(account) ? this.inner.read(account) : null;
  }
}
