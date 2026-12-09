import { readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { SLOT_SERVICE, SourceKind, VaultState } from "../src/swap/constants.js";
import { SwapRefusedError } from "../src/swap/errors.js";
import { folderCredentialService } from "../src/swap/identity.js";
import { type LoginProcessRunner, VaultLogin } from "../src/swap/vault-login.js";
import {
  createLab,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
  listFiles,
  snapshotTree,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) {
    throw new Error("fictitious account does not exist");
  }
  return found;
}

/** Fictitious "claude auth login": writes the identity and the credential into the CLAUDE_CONFIG_DIR folder, as the CLI would. */
class FakeLoginRunner implements LoginProcessRunner {
  readonly requests: { command: string; args: readonly string[]; env: Readonly<Record<string, string>> }[] =
    [];
  constructor(
    private readonly lab: Lab,
    private readonly outcome: { account: FictionalAccount; generation: number } | { exitCode: number },
    private readonly where: "keychain" | "file" = "keychain",
  ) {}
  async run(request: {
    command: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
  }): Promise<number> {
    this.requests.push(request);
    if ("exitCode" in this.outcome) {
      return this.outcome.exitCode;
    }
    const folder = request.env.CLAUDE_CONFIG_DIR;
    if (folder === undefined) {
      throw new Error("login without CLAUDE_CONFIG_DIR");
    }
    const { account: fictional, generation } = this.outcome;
    await writeFile(
      join(folder, ".claude.json"),
      JSON.stringify({ oauthAccount: fictional.oauthAccount, numStartups: 1 }),
    );
    if (this.where === "keychain") {
      await this.lab.keychain.write(
        folderCredentialService(SLOT_SERVICE, folder),
        KEYCHAIN_ACCOUNT,
        fictional.credential(generation),
      );
    } else {
      await writeFile(join(folder, ".credentials.json"), fictional.credential(generation));
    }
    return 0;
  }
}

function loginFor(lab: Lab, runner: LoginProcessRunner, baseEnv: Record<string, string> = {}): VaultLogin {
  const swapper = lab.swapper();
  return new VaultLogin({
    paths: lab.paths,
    keychain: lab.keychain,
    keychainAccount: KEYCHAIN_ACCOUNT,
    vault: swapper.vault,
    runner,
    baseEnv,
  });
}

async function loginFolders(lab: Lab): Promise<string[]> {
  try {
    return (await readdir(lab.paths.home)).filter((name) => name.startsWith("login-"));
  } catch {
    return [];
  }
}

describe("one live holder per credential: importing from a folder", () => {
  it("given an assistant folder with a live credential, when importing without --allow-shared-owner, then it refuses and copies nothing", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const before = await snapshotTree(lab.paths.labKeychainDir);
    // When
    const attempt = lab.swapper().vault.import("b", { kind: SourceKind.Folder, path: folder }, null);
    // Then
    await expect(attempt).rejects.toThrow(/two places/);
    await expect(attempt).rejects.toBeInstanceOf(SwapRefusedError);
    expect(await snapshotTree(lab.paths.labKeychainDir)).toEqual(before);
    expect((await lab.swapper().loadState()).accounts.b).toBeUndefined();
  });

  it("given the refusal, when the message is read, then it recommends vault login", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    // When
    const error = await lab
      .swapper()
      .vault.import("b", { kind: SourceKind.Folder, path: folder }, null)
      .catch((caught: unknown) => caught);
    // Then
    expect((error as Error).message).toContain("cca vault login");
    expect((error as Error).message).toContain("--allow-shared-owner");
  });

  it("given --allow-shared-owner, when importing from the folder, then it copies and the state records the source folder", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    // When
    const result = await lab
      .swapper()
      .vault.import("b", { kind: SourceKind.Folder, path: folder }, null, { allowSharedOwner: true });
    // Then
    expect(result.warnings.join(" ")).toMatch(/one live holder per account/);
    expect((await lab.swapper().loadState()).accounts.b?.sourceFolder).toBe(folder);
  });

  it("given the default slot, when importing without the option, then it is still allowed (same holder)", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    // When
    const result = await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    // Then
    expect(result.source).toBe(SourceKind.Slot);
  });

  it("given the CLI, when importing from a folder without the option, then it exits with code 1 and warns; with the option, it imports and adds the account to the registry", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const out: string[] = [];
    const err: string[] = [];
    let exitCode = 0;
    const run = async (args: string[]): Promise<void> => {
      const program = new Command("cca").exitOverride();
      registerSwapCommands(program, {
        env: {
          CCA_HOME: lab.paths.home,
          CCA_USER_HOME: lab.paths.userHome,
          CCA_KEYCHAIN_BACKEND: "file",
        },
        io: { out: (text) => out.push(text), err: (text) => err.push(text) },
        setExitCode: (code) => {
          exitCode = code;
        },
        keychainAccount: KEYCHAIN_ACCOUNT,
      });
      await program.parseAsync(args, { from: "user" });
    };
    // When
    await run(["vault", "import", "b", "--from", folder]);
    const refusedCode = exitCode;
    const refusedText = err.join("\n");
    await run(["vault", "import", "b", "--from", folder, "--allow-shared-owner"]);
    // Then
    expect(refusedCode).toBe(1);
    expect(refusedText).toContain("cca vault login");
    expect(exitCode).toBe(0);
    expect(err.join("\n")).toContain("two live holders");
    expect(out.join("\n")).toContain("added to the registry");
  });
});

describe("cca vault login (independent login)", () => {
  it("given a login that succeeds, when storing, then the account is parked with source login, no source folder, and the runner received auth login with its own folder", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    // When
    const result = await loginFor(lab, runner, {
      PATH: "/usr/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "FICT-PROCESS-TOKEN",
      CLAUDE_CONFIG_DIR: "/inherited",
    }).login("b", { label: "Account B", replace: false });
    // Then
    const request = runner.requests[0];
    expect(request?.args).toEqual(["auth", "login"]);
    expect(request?.env.CLAUDE_CONFIG_DIR).toContain(lab.paths.home);
    expect(request?.env.CLAUDE_CONFIG_DIR).not.toBe("/inherited");
    expect(request?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(request?.env.PATH).toBe("/usr/bin");
    expect(result.source).toBe(SourceKind.Login);
    const entry = (await lab.swapper().loadState()).accounts.b;
    expect(entry?.state).toBe(VaultState.Parked);
    expect(entry?.sourceFolder).toBeNull();
    expect(entry?.vaultObsolete).toBe(false);
    expect((await lab.swapper().vault.get("b")).credential).toBe(account(lab, "b").credential(1));
  });

  it("given a completed login, when it finishes, then the temporary folder and the Keychain item with its suffix are gone", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    const itemsBefore = await listFiles(lab.paths.labKeychainDir);
    // When
    await loginFor(lab, runner).login("b", { label: null, replace: false });
    // Then
    expect(await loginFolders(lab)).toEqual([]);
    const folder = runner.requests[0]?.env.CLAUDE_CONFIG_DIR ?? "";
    expect(await lab.keychain.exists(folderCredentialService(SLOT_SERVICE, folder), KEYCHAIN_ACCOUNT)).toBe(
      false,
    );
    const itemsAfter = await listFiles(lab.paths.labKeychainDir);
    expect(itemsAfter.length).toBe(itemsBefore.length + 1);
  });

  it("given the CLI writing the credential to .credentials.json, when storing, then it works too", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "c"), generation: 2 }, "file");
    // When
    await loginFor(lab, runner).login("c", { label: null, replace: false });
    // Then
    expect((await lab.swapper().vault.get("c")).credential).toBe(account(lab, "c").credential(2));
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("given a login that fails (code 1), when it runs, then nothing is stored and the temporary folder is deleted", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    // When
    const attempt = loginFor(lab, new FakeLoginRunner(lab, { exitCode: 1 })).login("b", {
      label: null,
      replace: false,
    });
    // Then
    await expect(attempt).rejects.toThrow(/code 1/);
    expect((await lab.swapper().loadState()).accounts.b).toBeUndefined();
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("given a login that finishes without writing a credential, when it runs, then it refuses and cleans up", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner: LoginProcessRunner = { run: async () => 0 };
    // When
    const attempt = loginFor(lab, runner).login("b", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/credential and identity were not found/);
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("given an id already in the vault, when logging in without --replace, then it refuses before opening the login", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 3 });
    // When
    const attempt = loginFor(lab, runner).login("a", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/--replace/);
    expect(runner.requests).toHaveLength(0);
  });

  it("given --replace with the same real account, when redoing the login of an active account, then it stays active and the vault keeps the new login as a backup", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 9 });
    // When
    await loginFor(lab, runner).login("a", { label: null, replace: true });
    // Then
    const state = await lab.swapper().loadState();
    expect(state.activeAccountId).toBe("a");
    expect(state.accounts.a?.state).toBe(VaultState.Active);
    expect((await lab.swapper().vault.get("a")).credential).toBe(account(lab, "a").credential(9));
  });

  it("given --replace with a different real account, when the login belongs to someone else, then it refuses", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    // When
    const attempt = loginFor(lab, runner).login("a", { label: null, replace: true });
    // Then
    await expect(attempt).rejects.toThrow(/different real account/);
    expect((await lab.swapper().vault.get("a")).credential).toBe(account(lab, "a").credential(1));
  });

  it("given the same real account already in the vault under another id, when logging in, then it refuses and cleans up", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);
    const runner = new FakeLoginRunner(lab, { account: account(lab, "a"), generation: 2 });
    // When
    const attempt = loginFor(lab, runner).login("a-other", { label: null, replace: false });
    // Then
    await expect(attempt).rejects.toThrow(/already in the vault as a/);
    expect(await loginFolders(lab)).toEqual([]);
  });

  it("given a completed login, when scanning the journal, state, CLI output and state folder, then no fictitious secret appears", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const out: string[] = [];
    const err: string[] = [];
    const runner = new FakeLoginRunner(lab, { account: account(lab, "b"), generation: 1 });
    const program = new Command("cca").exitOverride();
    registerSwapCommands(program, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
      setExitCode: () => {},
      keychainAccount: KEYCHAIN_ACCOUNT,
      loginRunner: runner,
      baseEnv: { PATH: "/usr/bin" },
    });
    // When
    await program.parseAsync(["vault", "login", "b", "--label", "Account B"], { from: "user" });
    // Then
    const text = [...out, ...err].join("\n");
    expect(text).toContain("independent login");
    expect(text).toContain("added to the registry");
    const files = await snapshotTree(lab.paths.home);
    for (const [name, content] of Object.entries(files)) {
      if (name.startsWith("lab-keychain/")) continue;
      for (const secret of account(lab, "b").secrets(1)) {
        expect(content, name).not.toContain(secret);
      }
    }
    for (const secret of account(lab, "b").secrets(1)) {
      expect(text).not.toContain(secret);
    }
    expect((await stat(join(lab.paths.home, "accounts.json"))).mode & 0o777).toBe(0o600);
  });
});
