import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Platform } from "../src/core/platform.js";
import { CredentialsFileKeychain, isFolderLoginService } from "../src/keychain/credentials-file-keychain.js";
import { KeychainError } from "../src/keychain/errors.js";
import { createKeychain } from "../src/keychain/factory.js";

const SLOT = "Claude Code-credentials";
const ACCOUNT = "linux-user";
const FAKE_LOGIN = '{"claudeAiOauth":{"accessToken":"fake-access","refreshToken":"fake-refresh"}}';

describe("CredentialsFileKeychain (Linux backend)", () => {
  let root: string;
  let slotFile: string;
  let vaultDir: string;
  let keychain: CredentialsFileKeychain;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "cca-credfile-"));
    slotFile = join(root, ".claude", ".credentials.json");
    vaultDir = join(root, "vault");
    keychain = new CredentialsFileKeychain({ slotService: SLOT, slotFile, vaultDir });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("given the default login slot, when writing and reading it, then it is ~/.claude/.credentials.json with mode 0600", async () => {
    // When
    await keychain.write(SLOT, ACCOUNT, FAKE_LOGIN);

    // Then
    expect(await readFile(slotFile, "utf8")).toBe(FAKE_LOGIN);
    expect(await keychain.read(SLOT, ACCOUNT)).toBe(FAKE_LOGIN);
    expect(await keychain.exists(SLOT, ACCOUNT)).toBe(true);
    expect((await stat(slotFile)).mode & 0o777).toBe(0o600);
    expect(await keychain.modifiedAt(SLOT, ACCOUNT)).toBeInstanceOf(Date);
  });

  it("given a missing slot, when reading, checking and deleting it, then nothing is found and nothing throws", async () => {
    // When / Then
    expect(await keychain.read(SLOT, ACCOUNT)).toBeUndefined();
    expect(await keychain.exists(SLOT, ACCOUNT)).toBe(false);
    expect(await keychain.modifiedAt(SLOT, ACCOUNT)).toBeUndefined();
    await expect(keychain.delete(SLOT, ACCOUNT)).resolves.toBeUndefined();
  });

  it("given a slot, when deleting it, then the file is gone", async () => {
    // Given
    await keychain.write(SLOT, ACCOUNT, FAKE_LOGIN);

    // When
    await keychain.delete(SLOT, ACCOUNT);

    // Then
    expect(await keychain.exists(SLOT, ACCOUNT)).toBe(false);
  });

  it("given a vault service, when writing it, then it is a 0600 file in a 0700 folder and never touches the slot", async () => {
    // When
    await keychain.write("claude-accounts.work-a", ACCOUNT, FAKE_LOGIN);

    // Then
    expect(await keychain.read("claude-accounts.work-a", ACCOUNT)).toBe(FAKE_LOGIN);
    expect((await stat(vaultDir)).mode & 0o777).toBe(0o700);
    const [file] = await readdir(vaultDir);
    expect((await stat(join(vaultDir, file ?? ""))).mode & 0o777).toBe(0o600);
    expect(await keychain.exists(SLOT, ACCOUNT)).toBe(false);
  });

  it("given a vault folder created with loose permissions, when writing, then the folder is tightened to 0700", async () => {
    // Given
    await mkdir(vaultDir, { mode: 0o755 });

    // When
    await keychain.write("claude-accounts.work-a", ACCOUNT, FAKE_LOGIN);

    // Then
    expect((await stat(vaultDir)).mode & 0o777).toBe(0o700);
  });

  it("given the slot is a symbolic link, when writing, then it is refused and the link target is not touched", async () => {
    // Given
    const outside = join(root, "outside.txt");
    await writeFile(outside, "precious", "utf8");
    await mkdir(join(root, ".claude"), { recursive: true });
    await symlink(outside, slotFile);

    // When / Then
    await expect(keychain.write(SLOT, ACCOUNT, FAKE_LOGIN)).rejects.toThrow();
    expect(await readFile(outside, "utf8")).toBe("precious");
  });

  it("given the vault folder is a symbolic link, when writing, then it is refused", async () => {
    // Given
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, vaultDir);

    // When / Then
    await expect(keychain.write("claude-accounts.work-a", ACCOUNT, FAKE_LOGIN)).rejects.toThrow();
    expect(await readdir(elsewhere)).toEqual([]);
  });

  it("given the slot is a directory, when writing, then it is refused", async () => {
    // Given
    await mkdir(slotFile, { recursive: true });

    // When / Then
    await expect(keychain.write(SLOT, ACCOUNT, FAKE_LOGIN)).rejects.toThrow();
  });

  it("given a folder login service name, when reading, writing, checking and deleting, then reads find nothing, writes are refused and deletes do nothing", async () => {
    // Given
    const folderService = `${SLOT}-a1b2c3d4`;

    // When / Then
    expect(await keychain.read(folderService, ACCOUNT)).toBeUndefined();
    expect(await keychain.exists(folderService, ACCOUNT)).toBe(false);
    expect(await keychain.modifiedAt(folderService, ACCOUNT)).toBeUndefined();
    await expect(keychain.write(folderService, ACCOUNT, FAKE_LOGIN)).rejects.toBeInstanceOf(KeychainError);
    await expect(keychain.delete(folderService, ACCOUNT)).resolves.toBeUndefined();
  });

  it("given service names, when asking what a folder login is, then only the slot name plus eight hex digits is one", () => {
    // When / Then
    expect(isFolderLoginService(SLOT, `${SLOT}-0123abcd`)).toBe(true);
    expect(isFolderLoginService(SLOT, `${SLOT}-0123ABCD`)).toBe(false);
    expect(isFolderLoginService(SLOT, `${SLOT}-0123abc`)).toBe(false);
    expect(isFolderLoginService(SLOT, SLOT)).toBe(false);
    expect(isFolderLoginService(SLOT, "claude-accounts.work-a")).toBe(false);
  });

  it("given the environment, when creating a keychain per platform, then Linux gets the credentials file, macOS the Keychain and the sandbox variable wins", () => {
    // Given
    const env = { CCA_HOME: join(root, "home"), CCA_USER_HOME: root };

    // When / Then
    expect(createKeychain(env, Platform.Linux).backend).toBe("credentials-file");
    expect(createKeychain(env, Platform.Macos).backend).toBe("keychain");
    expect(createKeychain({ ...env, CCA_KEYCHAIN_BACKEND: "file" }, Platform.Linux).backend).toBe("file");
    expect(createKeychain({ ...env, CCA_KEYCHAIN_BACKEND: "file" }, Platform.Macos).backend).toBe("file");
  });
});
