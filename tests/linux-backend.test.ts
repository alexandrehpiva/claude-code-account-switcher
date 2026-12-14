import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CcaPaths, resolvePaths } from "../src/core/paths.js";
import { CredentialsFileKeychain } from "../src/keychain/credentials-file-keychain.js";
import { SLOT_SERVICE, SourceKind } from "../src/swap/constants.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { type LoginProcessRunner, VaultLogin } from "../src/swap/vault-login.js";
import {
  fictionalAccount,
  KEYCHAIN_ACCOUNT,
  MutableClock,
  SHARED,
  SLOT_JSON_OTHER_KEYS,
} from "./swap-helpers.js";

const alice = fictionalAccount("a");
const bruno = fictionalAccount("b");

let root: string;
let paths: CcaPaths;
let keychain: CredentialsFileKeychain;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cca-linux-"));
  paths = resolvePaths({ CCA_HOME: join(root, "cca-home"), CCA_USER_HOME: join(root, "user-home") });
  await mkdir(paths.userHome, { recursive: true });
  keychain = new CredentialsFileKeychain({
    slotService: SLOT_SERVICE,
    slotFile: paths.slotCredentialsFile,
    vaultDir: paths.vaultDir,
  });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function swapper(): HotSwapper {
  return new HotSwapper({
    paths,
    keychain,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: new MutableClock(new Date("2026-12-07T12:00:00.000Z")),
    recentWriteWindowMs: 0,
  });
}

/** Claude Code on Linux: the login in ~/.claude/.credentials.json, the identity in ~/.claude.json. */
async function seedSlot(): Promise<void> {
  await mkdir(join(paths.userHome, ".claude"), { recursive: true });
  await writeFile(paths.slotCredentialsFile, alice.credential(1), { mode: 0o600 });
  await writeFile(
    paths.defaultClaudeJson,
    `${JSON.stringify({ oauthAccount: alice.oauthAccount, ...SLOT_JSON_OTHER_KEYS }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/** A configuration folder as Claude Code writes it on Linux: <folder>/.credentials.json. */
async function seedFolder(): Promise<string> {
  const folder = join(root, "folder-b");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, ".claude.json"), JSON.stringify({ oauthAccount: bruno.oauthAccount }));
  await writeFile(join(folder, ".credentials.json"), bruno.credential(1), { mode: 0o600 });
  return folder;
}

async function vaultFiles(): Promise<string[]> {
  return (await readdir(paths.vaultDir).catch(() => [])).filter((name) => !name.startsWith("."));
}

describe("swap and undo on the Linux backend (throwaway home, fictional logins)", () => {
  it("given the slot in ~/.claude/.credentials.json and a folder login, when importing, swapping and undoing, then the slot file follows and every file stays private", async () => {
    // Given
    await seedSlot();
    const folder = await seedFolder();
    const hot = swapper();
    await hot.vault.import("a", { kind: SourceKind.Slot }, null);
    await hot.vault.import("b", { kind: SourceKind.Folder, path: folder }, null, SHARED);

    // When
    const swapped = await hot.swap("b");
    const afterSwap = await readFile(paths.slotCredentialsFile, "utf8");
    const identityAfterSwap = await readFile(paths.defaultClaudeJson, "utf8");
    const undone = await hot.undo();
    const afterUndo = await readFile(paths.slotCredentialsFile, "utf8");

    // Then
    expect(swapped.outcome).toBe("committed");
    expect(afterSwap).toBe(bruno.credential(1));
    expect(identityAfterSwap).toContain(String(bruno.oauthAccount.emailAddress));
    expect(identityAfterSwap).toContain('"numStartups": 42');
    expect(undone.outcome).toBe("committed");
    expect(afterUndo).toBe(alice.credential(1));
    expect((await stat(paths.slotCredentialsFile)).mode & 0o777).toBe(0o600);
    expect((await stat(paths.vaultDir)).mode & 0o777).toBe(0o700);
    for (const name of await vaultFiles()) {
      expect((await stat(join(paths.vaultDir, name))).mode & 0o777).toBe(0o600);
    }
    expect((await vaultFiles()).length).toBeGreaterThanOrEqual(2);
  });

  it("given a folder login only in <folder>/.credentials.json, when the vault logs in through a fake claude, then the credential is found there and the temporary folder is removed", async () => {
    // Given
    const runner: LoginProcessRunner = {
      run: async (request) => {
        const folder = request.env.CLAUDE_CONFIG_DIR as string;
        await writeFile(join(folder, ".claude.json"), JSON.stringify({ oauthAccount: bruno.oauthAccount }));
        await writeFile(join(folder, ".credentials.json"), bruno.credential(2), { mode: 0o600 });
        return 0;
      },
    };
    const hot = swapper();
    const login = new VaultLogin({
      paths,
      keychain,
      keychainAccount: KEYCHAIN_ACCOUNT,
      vault: hot.vault,
      runner,
      baseEnv: {},
    });

    // When
    await login.login("b", { label: null, replace: false });

    // Then
    expect((await hot.loadState()).accounts.b).toBeDefined();
    expect(await hot.vault.has("b")).toBe(true);
    const leftovers = (await readdir(paths.home)).filter((name) => name.startsWith("login-"));
    expect(leftovers).toEqual([]);
  });

  it("given a symbolic link where the slot file goes, when swapping, then the swap does not write through the link", async () => {
    // Given
    await seedSlot();
    const folder = await seedFolder();
    const hot = swapper();
    await hot.vault.import("a", { kind: SourceKind.Slot }, null);
    await hot.vault.import("b", { kind: SourceKind.Folder, path: folder }, null, SHARED);
    const outside = join(root, "outside.json");
    await writeFile(outside, alice.credential(1));
    await rm(paths.slotCredentialsFile);
    await symlink(outside, paths.slotCredentialsFile);

    // When
    const report = await hot.swap("b");

    // Then
    expect(report.outcome).not.toBe("committed");
    expect(await readFile(outside, "utf8")).toBe(alice.credential(1));
  });
});
