import type { AccountRecord, UsageSample } from "../core/types.js";
import type { UsageSource } from "./usage-source.js";

/**
 * Wraps a source and turns it off for accounts where it would give the wrong answer. Example: `claude -p /usage`
 * for an account without its own folder measures the default slot, which may hold another account; for an account
 * stored in the vault that source does not apply and the account is left with only the cache and files.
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
