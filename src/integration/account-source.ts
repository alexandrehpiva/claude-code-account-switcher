import type { CcaPaths } from "../core/paths.js";
import type { AccountRecord } from "../core/types.js";
import type { RegistryFile } from "../registry/schema.js";
import { RegistryStore } from "../registry/store.js";
import { type SwapState, SwapStateStore, swapStatePath } from "../swap/state-store.js";
import { type AccountView, buildAccountViews } from "./slot-model.js";

export interface AccountSnapshot {
  readonly registry: RegistryFile;
  readonly state: SwapState;
  readonly views: readonly AccountView[];
}

/**
 * Reads the registry (accounts.json) and the vault state (swap-state.json) and joins the two. Read-only: it
 * never writes either one, nor touches the Keychain. It is the single source of "who each account is and where it is".
 */
export class AccountSource {
  private readonly registry: RegistryStore;
  private readonly stateStore: SwapStateStore;

  constructor(paths: CcaPaths) {
    this.registry = new RegistryStore(paths.registryFile);
    this.stateStore = new SwapStateStore(swapStatePath(paths));
  }

  async load(): Promise<AccountSnapshot> {
    const [registry, state] = await Promise.all([this.registry.load(), this.stateStore.load()]);
    return { registry, state, views: buildAccountViews(registry.accounts, state) };
  }

  async accounts(): Promise<readonly AccountRecord[]> {
    return (await this.load()).views.map((view) => view.account);
  }
}
