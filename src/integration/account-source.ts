import type { CcaPaths } from "../core/paths.js";
import type { AccountId, AccountRecord } from "../core/types.js";
import { readFolderAccountHash } from "../registry/discover.js";
import type { RegistryFile } from "../registry/schema.js";
import { RegistryStore } from "../registry/store.js";
import { type SwapState, SwapStateStore, swapStatePath } from "../swap/state-store.js";
import { type AccountView, buildAccountViews, detectIdentityIssues } from "./slot-model.js";

export interface AccountSnapshot {
  readonly registry: RegistryFile;
  readonly state: SwapState;
  readonly views: readonly AccountView[];
  /** What each folder account is logged in as now (hash); no entry = no login read. Feeds the usage cache. */
  readonly liveHashes: ReadonlyMap<AccountId, string>;
}

/**
 * Reads the registry (accounts.json) and the vault state (swap-state.json) and joins the two. Read-only: it
 * never writes either one, nor touches the Keychain. It is the single source of "who each account is and where it is".
 */
export class AccountSource {
  private readonly registry: RegistryStore;
  private readonly stateStore: SwapStateStore;

  constructor(private readonly paths: CcaPaths) {
    this.registry = new RegistryStore(paths.registryFile);
    this.stateStore = new SwapStateStore(swapStatePath(paths));
  }

  async load(): Promise<AccountSnapshot> {
    const [registry, state] = await Promise.all([this.registry.load(), this.stateStore.load()]);
    const live = new Map<AccountId, string>();
    for (const account of registry.accounts) {
      if (account.configDir === null) continue;
      const hash = await readFolderAccountHash(account.configDir, this.paths.userHome);
      if (hash !== null) live.set(account.id, hash);
    }
    const issues = detectIdentityIssues(registry.accounts, live);
    return { registry, state, views: buildAccountViews(registry.accounts, state, issues), liveHashes: live };
  }

  async accounts(): Promise<readonly AccountRecord[]> {
    return (await this.load()).views.map((view) => view.account);
  }
}
