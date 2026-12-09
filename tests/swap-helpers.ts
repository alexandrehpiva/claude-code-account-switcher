import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CcaPaths, resolvePaths } from "../src/core/paths.js";
import type { ClockPort, KeychainPort } from "../src/core/types.js";
import { FileKeychain } from "../src/keychain/file-keychain.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { folderCredentialService, type OAuthAccount } from "../src/swap/identity.js";
import { HotSwapper, type SwapConfig, type SwapHooks } from "../src/swap/swapper.js";

export const KEYCHAIN_ACCOUNT = "fictitious-user";

/** Lab: importing from a folder with a shared holder, accepted on purpose. */
export const SHARED = { allowSharedOwner: true } as const;

export class MutableClock implements ClockPort {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current);
  }
  set(date: Date): void {
    this.current = date;
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export interface FictionalAccount {
  readonly tag: string;
  readonly oauthAccount: OAuthAccount;
  credential(generation: number): string;
  /** Every secret or identity value of this fictitious account (for leak scanning). */
  secrets(generation: number): string[];
}

export function fictionalAccount(tag: string): FictionalAccount {
  const padded = tag.padEnd(12, "0").slice(0, 12);
  const oauthAccount: OAuthAccount = {
    accountUuid: `0000aaaa-0000-4000-8000-${padded}`,
    emailAddress: `fictitious-${tag}@example.invalid`,
    organizationUuid: `0000bbbb-0000-4000-8000-${padded}`,
    organizationName: `Fictitious Org ${tag}`,
    organizationType: "claude_team",
    displayName: `Fictitious Name ${tag}`,
    hasExtraUsageEnabled: true,
  };
  const credential = (generation: number): string =>
    JSON.stringify({
      claudeAiOauth: {
        accessToken: `FICT-ACCESS-${tag}-${generation}`,
        refreshToken: `FICT-REFRESH-${tag}-${generation}`,
        expiresAt: 4102444800000,
        scopes: ["user:inference"],
        subscriptionType: "pro",
      },
    });
  return {
    tag,
    oauthAccount,
    credential,
    secrets: (generation) => [
      `FICT-ACCESS-${tag}-${generation}`,
      `FICT-REFRESH-${tag}-${generation}`,
      String(oauthAccount.emailAddress),
      String(oauthAccount.accountUuid),
      String(oauthAccount.organizationUuid),
    ],
  };
}

export interface Lab {
  readonly root: string;
  readonly paths: CcaPaths;
  readonly keychain: FileKeychain;
  readonly clock: MutableClock;
  readonly slotJson: string;
  readonly accounts: Record<string, FictionalAccount>;
  swapper(overrides?: Partial<SwapConfig>, hooks?: SwapHooks): HotSwapper;
  config(overrides?: Partial<SwapConfig>): SwapConfig;
  readSlotCredential(): Promise<string | undefined>;
  readSlotJson(): Promise<string | undefined>;
  /** Writes the slot as Claude Code would: credential in the item and identity + caches in .claude.json. */
  seedSlot(account: FictionalAccount, generation: number): Promise<void>;
  /** Simulates the CLI refreshing the token of the account in the slot (only the credential changes). */
  renewSlot(account: FictionalAccount, generation: number): Promise<void>;
  /** Creates an account folder (like an assistant's) and returns its path. */
  seedFolder(account: FictionalAccount, generation: number): Promise<string>;
  cleanup(): Promise<void>;
}

export const SLOT_JSON_OTHER_KEYS = {
  numStartups: 42,
  cachedFeatureFlags: { alpha: true, beta: [1, 2, 3] },
  projects: { "/fictitious/project": { allowedTools: [] } },
};

export async function createLab(): Promise<Lab> {
  const root = await mkdtemp(join(tmpdir(), "cca-swap-"));
  const env = {
    CCA_HOME: join(root, "cca-home"),
    CCA_USER_HOME: join(root, "user-home"),
    CCA_KEYCHAIN_BACKEND: "file",
  };
  const paths = resolvePaths(env);
  await mkdir(paths.userHome, { recursive: true });
  const keychain = new FileKeychain(paths.labKeychainDir);
  const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
  const accounts: Record<string, FictionalAccount> = {
    a: fictionalAccount("a"),
    b: fictionalAccount("b"),
    c: fictionalAccount("c"),
  };
  const config = (overrides: Partial<SwapConfig> = {}): SwapConfig => ({
    paths,
    keychain,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock,
    recentWriteWindowMs: 0,
    ...overrides,
  });
  const lab: Lab = {
    root,
    paths,
    keychain,
    clock,
    slotJson: paths.defaultClaudeJson,
    accounts,
    config,
    swapper: (overrides = {}, hooks) =>
      new HotSwapper(config({ ...overrides, ...(hooks === undefined ? {} : { hooks }) })),
    readSlotCredential: () => keychain.read(SLOT_SERVICE, KEYCHAIN_ACCOUNT),
    readSlotJson: async () => {
      try {
        return await readFile(paths.defaultClaudeJson, "utf8");
      } catch {
        return undefined;
      }
    },
    seedSlot: async (account, generation) => {
      await keychain.write(SLOT_SERVICE, KEYCHAIN_ACCOUNT, account.credential(generation));
      const document = { oauthAccount: account.oauthAccount, ...SLOT_JSON_OTHER_KEYS };
      await writeFile(paths.defaultClaudeJson, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
    },
    renewSlot: async (account, generation) => {
      await keychain.write(SLOT_SERVICE, KEYCHAIN_ACCOUNT, account.credential(generation));
    },
    seedFolder: async (account, generation) => {
      const folder = join(root, `folder-${account.tag}`);
      await mkdir(folder, { recursive: true });
      await writeFile(
        join(folder, ".claude.json"),
        JSON.stringify({ oauthAccount: account.oauthAccount }, null, 2),
      );
      await keychain.write(
        folderCredentialService(SLOT_SERVICE, folder),
        KEYCHAIN_ACCOUNT,
        account.credential(generation),
      );
      return folder;
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
  return lab;
}

/** Lab with A active in the slot (imported from the slot) and B parked in the vault (imported from a folder). */
export async function createLabWithAAndB(): Promise<Lab> {
  const lab = await createLab();
  await lab.seedSlot(lab.accounts.a as FictionalAccount, 1);
  const swapper = lab.swapper();
  await swapper.vault.import("a", { kind: "slot" }, null);
  const folder = await lab.seedFolder(lab.accounts.b as FictionalAccount, 1);
  await swapper.vault.import("b", { kind: "folder", path: folder }, null, SHARED);
  return lab;
}

/** Lists all files (relative path) under a folder, recursively. */
export async function listFiles(directory: string): Promise<string[]> {
  const result: string[] = [];
  async function walk(current: string, prefix: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return;
    }
    for (const name of entries.sort()) {
      const full = join(current, name);
      const relative = prefix === "" ? name : `${prefix}/${name}`;
      if ((await stat(full)).isDirectory()) {
        await walk(full, relative);
      } else {
        result.push(relative);
      }
    }
  }
  await walk(directory, "");
  return result;
}

/** Snapshot of a folder's content (path -> text), to prove nothing changed. */
export async function snapshotTree(directory: string): Promise<Record<string, string>> {
  const files = await listFiles(directory);
  const entries: Record<string, string> = {};
  for (const file of files) {
    entries[file] = await readFile(join(directory, file), "utf8");
  }
  return entries;
}

/** Wraps a vault to inject write failures. */
export class FaultyKeychain implements KeychainPort {
  failWritesTo: ((service: string) => boolean) | null = null;
  corruptWritesTo: ((service: string) => boolean) | null = null;
  errorMessage = "injected vault failure";

  constructor(private readonly inner: FileKeychain) {}

  read(service: string, account: string): Promise<string | undefined> {
    return this.inner.read(service, account);
  }
  async write(service: string, account: string, secret: string): Promise<void> {
    if (this.failWritesTo?.(service) === true) {
      throw new Error(this.errorMessage);
    }
    if (this.corruptWritesTo?.(service) === true) {
      await this.inner.write(service, account, `${secret} `);
      return;
    }
    await this.inner.write(service, account, secret);
  }
  delete(service: string, account: string): Promise<void> {
    return this.inner.delete(service, account);
  }
  exists(service: string, account: string): Promise<boolean> {
    return this.inner.exists(service, account);
  }
  modifiedAt(service: string, account: string): Promise<Date | undefined> {
    return this.inner.modifiedAt(service, account);
  }
}
