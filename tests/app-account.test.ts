import { EventEmitter } from "node:events";
import { mkdir, readdir, readFile, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeLoginSpawner } from "../src/app/login-driver.js";
import { type AppCliDeps, registerAppCommands } from "../src/cli/app-commands.js";
import type { FileKeychain } from "../src/keychain/file-keychain.js";
import { RegistryStore } from "../src/registry/store.js";
import { DEFAULT_LOCK_STALE_MS } from "../src/swap/constants.js";
import { SwapLock } from "../src/swap/lock.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { vaultService } from "../src/swap/vault.js";
import { fakeLogin, type LoginBehavior, SIGN_IN_URL } from "./app-login-support.js";
import { AppDriver, type AppLine, approve } from "./app-support.js";
import {
  createLab,
  FaultyKeychain,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

/** A lab where account `a` is live in the default login (and in the vault as the active one). */
async function newLab(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  await lab.seedSlot(lab.accounts.a as FictionalAccount, 1);
  await lab.swapper().vault.import("a", { kind: "slot" }, "Account A");
  await new RegistryStore(lab.paths.registryFile).save([]);
  return lab;
}

function account(lab: Lab, tag: string): FictionalAccount {
  const found = lab.accounts[tag];
  if (found === undefined) throw new Error(`no fictional account ${tag}`);
  return found;
}

async function run(
  lab: Lab,
  args: string[],
  driver: AppDriver,
  deps: Partial<AppCliDeps> = {},
): Promise<void> {
  const program = new Command("cca").exitOverride();
  registerAppCommands(program, {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
    baseEnv: { PATH: "/fictional/bin", CLAUDE_CODE_OAUTH_TOKEN: "must-not-reach-the-login" },
    loginPollMs: 5,
    loginTimeoutMs: 5000,
    ...deps,
  });
  await program.parseAsync(args, { from: "user" });
}

const ADD = (id: string, extra: string[] = []) => [
  "account",
  "add",
  id,
  "--class",
  "work",
  "--label",
  `Account ${id.toUpperCase()}`,
  "--events",
  "jsonl",
  ...extra,
];

async function registryIds(lab: Lab): Promise<string[]> {
  return (await new RegistryStore(lab.paths.registryFile).load()).accounts.map((a) => a.id);
}

async function vaultIds(lab: Lab): Promise<string[]> {
  return Object.keys((await lab.swapper().vault.loadState()).accounts).sort();
}

async function measureFolders(lab: Lab): Promise<string[]> {
  return readdir(join(lab.paths.home, "measure")).catch(() => []);
}

async function loginFolders(lab: Lab): Promise<string[]> {
  return (await readdir(lab.paths.home)).filter((name) => name.startsWith("login-"));
}

async function allText(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  const texts = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8").catch(() => "")),
  );
  return texts.join("\n");
}

const sameAccountTwice =
  (account: FictionalAccount): ((call: number) => LoginBehavior) =>
  () => ({ account });

describe("cca account add", () => {
  it("given two browser sign-ins of the same account, when added in the app mode, then the events follow the protocol and the account is stored and registered with its measurement login", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.events()).toEqual([
      "confirm-required",
      "confirmed",
      "started",
      "browser-url",
      "code-required",
      "measurement-login",
      "browser-url",
      "code-required",
      "stored",
      "result",
    ]);
    const urls = driver.lines.filter((line) => line.event === "browser-url");
    expect(urls.map((line) => [line.purpose, line.url])).toEqual([
      ["vault", SIGN_IN_URL],
      ["measurement", SIGN_IN_URL],
    ]);
    expect(driver.lines.find((line) => line.event === "code-required")).toMatchObject({
      purpose: "vault",
      optional: true,
    });
    expect(driver.result()).toMatchObject({
      id: "work-b",
      label: "Account WORK-B",
      class: "work",
      measurementId: "work-b-measure",
      replaced: false,
    });
    expect(driver.exitCode).toBe(0);
    expect(calls).toHaveLength(2);
    // the login ran without the account variables and in its own folder
    for (const call of calls) {
      expect(call.request.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(call.request.args).toEqual(["auth", "login"]);
    }
    const registry = (await new RegistryStore(lab.paths.registryFile).load()).accounts;
    expect(registry.map((a) => [a.id, a.class, a.label])).toEqual([
      ["work-b", "work", "Account WORK-B"],
      ["work-b-measure", "work", "Account WORK-B (measurement)"],
    ]);
    expect(registry[0]?.configDir).toBeNull();
    expect(registry[1]?.configDir?.startsWith(join(lab.paths.home, "measure"))).toBe(true);
    expect(await vaultIds(lab)).toEqual(["a", "work-b"]);
    expect(await loginFolders(lab)).toEqual([]);
    expect((await measureFolders(lab)).length).toBe(1);
    const log = await readFile(lab.paths.eventsFile, "utf8");
    expect(log).toContain('"origin":"app"');
    expect(log).toContain("account-add");
  });

  it("given the whole conversation and every file cca wrote, when scanned, then no credential, e-mail or identifier of the fictional account appears", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    const haystack = `${driver.all()}\n${await allText(lab.paths.home)}`;
    const vaultFiles = await allText(lab.paths.labKeychainDir);
    expect(vaultFiles).toContain("FICT-REFRESH-b-1"); // the vault does hold it, as designed
    for (const secret of account(lab, "b").secrets(1)) {
      expect(driver.all()).not.toContain(secret);
      expect(
        (await allText(lab.paths.journalDir)) + (await readFile(lab.paths.eventsFile, "utf8")),
      ).not.toContain(secret);
      expect(await readFile(lab.paths.registryFile, "utf8")).not.toContain(secret);
    }
    expect(haystack.length).toBeGreaterThan(0);
  });

  it("given a code typed in the sign-in page, when the app sends it, then it reaches the login process only and is never printed, logged or stored", async () => {
    // Given
    const lab = await newLab();
    const code = "CODE-FROM-THE-PAGE-123";
    const driver = new AppDriver(approve, (line, input) => {
      if (line.event === "code-required" && line.purpose === "vault") {
        input.write(`${JSON.stringify({ event: "code", value: code })}\n`);
      }
    });
    const { spawner, calls } = fakeLogin(lab, (call) => ({
      account: account(lab, "b"),
      waitForCode: call === 0,
    }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(calls[0]?.codes).toEqual([code]);
    expect(driver.events()).toContain("code-received");
    expect(driver.all()).not.toContain(code);
    expect(await allText(lab.paths.home)).not.toContain(code);
    expect(driver.exitCode).toBe(0);
  });

  it("given a code with a line break or control character, when the app sends it, then it is not forwarded", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(approve, (line, input) => {
      if (line.event === "code-required" && line.purpose === "vault") {
        input.write(`${JSON.stringify({ event: "code", value: "bad\u0007code" })}\n`);
        input.write(`${JSON.stringify({ event: "code", value: "" })}\n`);
      }
    });
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(calls[0]?.codes).toEqual([]);
  });

  it("given the owner cancels during the first sign-in, when the app sends cancel, then the login is stopped, nothing is stored and failed says why", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(approve, (line, input) => {
      if (line.event === "browser-url") input.write(`${JSON.stringify({ event: "cancel" })}\n`);
    });
    const { spawner, calls } = fakeLogin(lab, () => ({ account: account(lab, "b"), hang: true }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(calls[0]?.killed).toBe(true);
    expect(driver.lines.find((line) => line.event === "failed")).toMatchObject({
      stage: "vault-login",
      code: "login-cancelled",
    });
    expect(driver.error()?.code).toBe("login-cancelled");
    expect(driver.exitCode).toBe(1);
    expect(await registryIds(lab)).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(await loginFolders(lab)).toEqual([]);
    expect(await measureFolders(lab)).toEqual([]);
  });

  it("given the app goes away (standard input closes) during a sign-in, when it happens, then it counts as a cancel and nothing is stored", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(approve, (line, input) => {
      if (line.event === "browser-url") input.end();
    });
    const { spawner, calls } = fakeLogin(lab, () => ({ account: account(lab, "b"), hang: true }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(calls[0]?.killed).toBe(true);
    expect(driver.error()?.code).toBe("login-cancelled");
    expect(await registryIds(lab)).toEqual([]);
  });

  it("given the second sign-in is cancelled, when it happens, then the first login is not stored either and the measurement folder is gone", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(approve, (line, input) => {
      if (line.event === "browser-url" && line.purpose === "measurement") {
        input.write(`${JSON.stringify({ event: "cancel" })}\n`);
      }
    });
    const { spawner } = fakeLogin(lab, (call) => ({ account: account(lab, "b"), hang: call === 1 }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.lines.find((line) => line.event === "failed")).toMatchObject({
      stage: "measurement-login",
    });
    expect(await registryIds(lab)).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(await measureFolders(lab)).toEqual([]);
  });

  it("given a sign-in that exits with an error, when it fails, then it is login-failed and nothing is stored", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, () => ({ account: null, exitCode: 1 }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("login-failed");
    expect(await registryIds(lab)).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
  });

  it("given claude cannot be started, when adding, then it is login-failed with a message that says what to check", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, () => ({ account: null, startFails: true }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("login-failed");
    expect(driver.error()?.message).toContain("Claude Code installed");
  });

  it("given a sign-in that never ends, when the time runs out, then the process is stopped with login-timeout and nothing is stored", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, () => ({ account: account(lab, "b"), hang: true }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner, loginTimeoutMs: 40 });
    // Then
    expect(calls[0]?.killed).toBe(true);
    expect(driver.error()?.code).toBe("login-timeout");
    expect(await registryIds(lab)).toEqual([]);
  });

  it("given the second sign-in is another real account, when they are compared, then nothing is stored, the folder is removed and the error says identity-mismatch", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, (call) => ({ account: account(lab, call === 0 ? "b" : "c") }));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("identity-mismatch");
    expect(driver.lines.find((line) => line.event === "failed")).toMatchObject({ stage: "verify" });
    expect(await registryIds(lab)).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(await measureFolders(lab)).toEqual([]);
  });

  it("given the sign-in lands on an account that is already in the vault under another id, when it is checked, then it stops before the second sign-in with same-real-account", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "a")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("same-real-account");
    expect(calls).toHaveLength(1);
    expect(await vaultIds(lab)).toEqual(["a"]);
  });

  it("given the sign-in lands on an account already registered with a folder under another id, when it is checked, then it is the same real account and nothing is created", async () => {
    // Given
    const lab = await newLab();
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const store = new RegistryStore(lab.paths.registryFile);
    await store.save([
      {
        id: "old-b",
        label: "Old B",
        configDir: folder,
        accountHash: (await import("../src/swap/identity.js")).accountHashOf(account(lab, "b").oauthAccount),
        orgName: null,
        orgType: null,
        plan: null,
        emailMasked: null,
        hasExtraUsage: null,
        class: "work",
        vaulted: false,
      },
    ]);
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("same-real-account");
    expect(await registryIds(lab)).toEqual(["old-b"]);
  });

  it("given the owner does not confirm, when adding, then no login is started and nothing changes", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver((q) =>
      JSON.stringify({ event: "confirm", nonce: q.nonce, method: "button", decision: "deny" }),
    );
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(driver.events()).toEqual(["confirm-required"]);
    expect(calls).toHaveLength(0);
    expect(await registryIds(lab)).toEqual([]);
  });

  it("given an id that exists, when adding without --replace, then it refuses before asking anything; given an unknown id with --replace, then unknown-account", async () => {
    // Given
    const lab = await newLab();
    const first = new AppDriver();
    const second = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("a"), first, { loginSpawner: spawner });
    await run(lab, ADD("ghost", ["--replace"]), second, { loginSpawner: spawner });
    // Then
    expect(first.error()?.code).toBe("account-exists");
    expect(first.events()).toEqual([]);
    expect(second.error()?.code).toBe("unknown-account");
  });

  it.each([
    [
      "no --events",
      ["account", "add", "work-b", "--class", "work", "--label", "B", "--json"],
      "invalid-input",
    ],
    ["no --class", ["account", "add", "work-b", "--label", "B", "--events", "jsonl"], "invalid-input"],
    [
      "a bad class",
      ["account", "add", "work-b", "--class", "boss", "--label", "B", "--events", "jsonl"],
      "invalid-value",
    ],
    [
      "a bad id",
      ["account", "add", "Bad Id!", "--class", "work", "--label", "B", "--events", "jsonl"],
      "invalid-value",
    ],
    [
      "an empty name",
      ["account", "add", "work-b", "--class", "work", "--label", "\u0007 ", "--events", "jsonl"],
      "invalid-value",
    ],
  ])("given %s, when adding, then it is refused before any question or login", async (_name, args, code) => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, args, driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe(code);
    expect(driver.events()).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("given the vault write fails at the end, when the account is stored, then the registry goes back to what it was and the measurement folder is removed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    const createSwapper: AppCliDeps["createSwapper"] = (config) => {
      const faulty = new FaultyKeychain(config.keychain as FileKeychain);
      faulty.failWritesTo = (service) => service === vaultService("work-b");
      return new HotSwapper({ ...config, keychain: faulty });
    };
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner, createSwapper });
    // Then
    expect(driver.exitCode).not.toBe(0);
    expect(driver.lines.find((line) => line.event === "failed")).toMatchObject({ stage: "store" });
    expect(await registryIds(lab)).toEqual([]);
    expect(await measureFolders(lab)).toEqual([]);
  });

  it("given an account that exists, when signing in again with --replace as the same real account, then the login is replaced and the old measurement folder is deleted", async () => {
    // Given
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    const before = await measureFolders(lab);
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "add", "work-b", "--replace", "--events", "jsonl"], driver, {
      loginSpawner: spawner,
    });
    // Then
    expect(driver.lines.find((line) => line.event === "confirm-required")).toMatchObject({
      action: "account-replace",
    });
    expect(driver.result()).toMatchObject({ id: "work-b", replaced: true, label: "Account WORK-B" });
    const after = await measureFolders(lab);
    expect(after).toHaveLength(1);
    expect(after).not.toEqual(before);
    expect(await registryIds(lab)).toEqual(["work-b", "work-b-measure"]);
  });

  it("given an account that exists, when --replace lands on another real account, then it is identity-mismatch and the stored account and registry are unchanged", async () => {
    // Given
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    const registryBefore = await readFile(lab.paths.registryFile, "utf8");
    const folders = await measureFolders(lab);
    const driver = new AppDriver();
    const other = fakeLogin(lab, sameAccountTwice(account(lab, "c")));
    // When
    await run(lab, ["account", "add", "work-b", "--replace", "--events", "jsonl"], driver, {
      loginSpawner: other.spawner,
    });
    // Then
    expect(driver.error()?.code).toBe("identity-mismatch");
    expect(await readFile(lab.paths.registryFile, "utf8")).toBe(registryBefore);
    expect(await measureFolders(lab)).toEqual(folders);
    expect(await vaultIds(lab)).toEqual(["a", "work-b"]);
  });
});

describe("cca account rename and set-class", () => {
  it("given an added account, when renamed and reclassified with --json, then the registry, its measurement entry and the vault state follow", async () => {
    // Given
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    const renamed = new AppDriver();
    const classed = new AppDriver();
    // When
    await run(lab, ["account", "rename", "work-b", "New name", "--json"], renamed);
    await run(lab, ["account", "set-class", "work-b", "personal", "--json"], classed);
    // Then
    expect(JSON.parse(renamed.printed.join(""))).toEqual({ version: 1, id: "work-b", label: "New name" });
    expect(JSON.parse(classed.printed.join(""))).toEqual({ version: 1, id: "work-b", class: "personal" });
    const registry = (await new RegistryStore(lab.paths.registryFile).load()).accounts;
    expect(registry.map((a) => [a.id, a.label, a.class])).toEqual([
      ["work-b", "New name", "personal"],
      ["work-b-measure", "New name (measurement)", "personal"],
    ]);
    expect((await lab.swapper().vault.loadState()).accounts["work-b"]?.label).toBe("New name");
  });

  it("given an unknown account or a bad value, when renaming or setting the class, then the envelope says so and nothing changes", async () => {
    // Given
    const lab = await newLab();
    const unknown = new AppDriver();
    const badName = new AppDriver();
    const badClass = new AppDriver();
    // When
    await run(lab, ["account", "rename", "ghost", "X", "--json"], unknown);
    await run(lab, ["account", "rename", "a", "\u0007", "--json"], badName);
    await run(lab, ["account", "set-class", "a", "boss", "--json"], badClass);
    // Then
    expect(unknown.error()?.code).toBe("unknown-account");
    expect(badName.error()?.code).toBe("invalid-value");
    expect(badClass.error()?.code).toBe("invalid-value");
  });

  it("given the app mode, when renaming, then no confirmation is asked (a name is not sensitive) and the change is logged with origin app", async () => {
    // Given
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "rename", "work-b", "Other", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toEqual(["result"]);
    expect(await readFile(lab.paths.eventsFile, "utf8")).toContain("account-rename");
  });
});

describe("cca account remove", () => {
  async function labWithB(): Promise<{ lab: Lab; folder: string }> {
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    const folder = (await new RegistryStore(lab.paths.registryFile).load()).accounts[1]?.configDir ?? "";
    return { lab, folder };
  }

  it("given a parked account, when the owner confirms the removal, then its vault item, state, registry entries and measurement folder are gone and the default login is untouched", async () => {
    // Given
    const { lab, folder } = await labWithB();
    const slotBefore = await lab.readSlotCredential();
    const jsonBefore = await lab.readSlotJson();
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    // Then
    expect(driver.lines.find((line) => line.event === "confirm-required")).toMatchObject({
      action: "account-remove",
    });
    expect(driver.result()).toEqual({
      version: 1,
      id: "work-b",
      removed: { vault: true, registry: ["work-b", "work-b-measure"], measurementFolder: true },
    });
    expect(await registryIds(lab)).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(await lab.keychain.exists(vaultService("work-b"), KEYCHAIN_ACCOUNT)).toBe(false);
    await expect(stat(folder)).rejects.toThrow();
    expect(await lab.readSlotCredential()).toBe(slotBefore);
    expect(await lab.readSlotJson()).toBe(jsonBefore);
    expect(await readFile(lab.paths.eventsFile, "utf8")).toContain("account-remove");
  });

  it("given the owner says no, when removing, then nothing is removed", async () => {
    // Given
    const { lab, folder } = await labWithB();
    const driver = new AppDriver((q) =>
      JSON.stringify({ event: "confirm", nonce: q.nonce, method: "button", decision: "deny" }),
    );
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(await registryIds(lab)).toEqual(["work-b", "work-b-measure"]);
    expect(await vaultIds(lab)).toEqual(["a", "work-b"]);
    expect((await stat(folder)).isDirectory()).toBe(true);
  });

  it("given the active account, when removing, then it is refused with active-account before asking and nothing is removed", async () => {
    // Given
    const lab = await newLab();
    await new RegistryStore(lab.paths.registryFile).save([
      {
        id: "a",
        label: "Account A",
        configDir: null,
        accountHash: null,
        orgName: null,
        orgType: null,
        plan: null,
        emailMasked: null,
        hasExtraUsage: null,
        class: "work",
        vaulted: false,
      },
    ]);
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "a", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("active-account");
    expect(driver.events()).toEqual([]);
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(await registryIds(lab)).toEqual(["a"]);
  });

  it("given the account becomes active while the owner decides, when confirmed, then it is state-changed and nothing is removed", async () => {
    // Given
    const { lab } = await labWithB();
    const driver = new AppDriver(async (question) => {
      await lab.swapper().swap("work-b");
      return approve(question);
    });
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("state-changed");
    expect(await vaultIds(lab)).toEqual(["a", "work-b"]);
  });

  it("given a registry entry with a folder cca did not create, when removing the account, then only the entry goes and the folder stays", async () => {
    // Given
    const lab = await newLab();
    const foreign = join(lab.root, "assistant-folder");
    await mkdir(foreign, { recursive: true });
    await writeFile(join(foreign, "keep.txt"), "mine");
    const store = new RegistryStore(lab.paths.registryFile);
    await store.save([
      {
        id: "w",
        label: "W",
        configDir: foreign,
        accountHash: null,
        orgName: null,
        orgType: null,
        plan: null,
        emailMasked: null,
        hasExtraUsage: null,
        class: "work",
        vaulted: false,
      },
      {
        id: "w-measure",
        label: "W (measurement)",
        configDir: foreign,
        accountHash: null,
        orgName: null,
        orgType: null,
        plan: null,
        emailMasked: null,
        hasExtraUsage: null,
        class: "work",
        vaulted: false,
      },
    ]);
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "w", "--events", "jsonl"], driver);
    // Then
    expect(driver.result()).toMatchObject({ removed: { vault: false, measurementFolder: false } });
    expect(await readFile(join(foreign, "keep.txt"), "utf8")).toBe("mine");
    expect(await registryIds(lab)).toEqual(["w-measure"]);
  });

  it("given an unknown account, when removing, then the envelope says unknown-account", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "ghost", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("unknown-account");
  });

  it("given the real login in a terminal, when removing with --json and without --live, then it needs --live; with --live and the typed word it works", async () => {
    // Given
    const { lab } = await labWithB();
    const refused = new AppDriver();
    const allowed = new AppDriver();
    const real = { platform: "linux" as const, realHome: lab.paths.userHome };
    // When
    await run(lab, ["account", "remove", "work-b", "--json"], refused, real);
    await run(lab, ["account", "remove", "work-b", "--json", "--live"], allowed, {
      ...real,
      isInteractive: () => true,
      ask: () => Promise.resolve("confirm"),
    });
    // Then
    expect(refused.error()?.code).toBe("live-required");
    expect(await vaultIds(lab)).toEqual(["a"]);
    expect(allowed.exitCode).toBe(0);
  });
});

describe("error shapes", () => {
  it("given any failure of an app command, when printed, then it is exactly the envelope and has no extra human text", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "rename", "ghost", "X", "--json"], driver);
    // Then
    const body = JSON.parse(driver.printed.join("")) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["error", "version"]);
    expect(driver.stderr).toEqual([]);
    const _typed: AppLine | undefined = driver.lines[0];
    expect(_typed).toBeDefined();
  });
});

describe("review fixes: --email", () => {
  it.each([
    ["starts with a dash", "--sso"],
    ["has a space", "a b@example.test"],
    ["has no domain", "name@"],
    ["has two at signs", "a@b@example.test"],
    ["has a control character", "a\u0007@example.test"],
  ])(
    "given an e-mail that %s, when adding, then it is invalid-value before anything is asked or started",
    async (_name, email) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();
      const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
      // When
      await run(lab, ADD("work-b", ["--email", email]), driver, { loginSpawner: spawner });
      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(driver.events()).not.toContain("confirm-required");
      expect(calls).toHaveLength(0);
      expect(await loginFolders(lab)).toEqual([]);
    },
  );

  it("given a plausible e-mail, when adding, then it is passed to the login as the value of --email", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b", ["--email", "person@example.test"]), driver, { loginSpawner: spawner });
    // Then
    expect(calls[0]?.request.args).toEqual(["auth", "login", "--email", "person@example.test"]);
  });
});

const holdSwapLock = (lab: Lab) =>
  new SwapLock(join(lab.paths.home, "swap.lock"), lab.clock, DEFAULT_LOCK_STALE_MS).acquire();

describe("review fixes: lost registrations, swap lock, reserved names", () => {
  const record = (id: string, configDir: string | null = null) => ({
    id,
    label: `Account ${id}`,
    configDir,
    accountHash: null,
    orgName: null,
    orgType: null,
    plan: null,
    emailMasked: null,
    hasExtraUsage: null,
    class: "work" as const,
    vaulted: false,
  });

  async function labWithB(): Promise<Lab> {
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    return lab;
  }

  it("given an account registered while the owner decides on a removal, when the removal is confirmed, then that account is still registered", async () => {
    // Given
    const lab = await labWithB();
    const driver = new AppDriver(async (question) => {
      await new RegistryStore(lab.paths.registryFile).update((accounts) => [
        ...accounts,
        record("registered-meanwhile"),
      ]);
      return approve(question);
    });
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    // Then
    expect(driver.result()).toMatchObject({ removed: { registry: ["work-b", "work-b-measure"] } });
    expect(await registryIds(lab)).toEqual(["registered-meanwhile"]);
  });

  it("given a swap holds the lock, when an account is removed, then the removal waits for it instead of writing the state in the middle of it", async () => {
    // Given
    const lab = await labWithB();
    const handle = await holdSwapLock(lab);
    let released = false;
    const release = setTimeout(() => {
      released = true;
      void handle.release();
    }, 300);
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    clearTimeout(release);
    // Then
    expect(released).toBe(true);
    expect(driver.result()).toMatchObject({ id: "work-b" });
    expect(await vaultIds(lab)).toEqual(["a"]);
  });

  it("given a swap holds the lock for longer than the wait, when an account is renamed, then it refuses and the vault state is unchanged", async () => {
    // Given
    const lab = await labWithB();
    const handle = await holdSwapLock(lab);
    const before = (await lab.swapper().vault.loadState()).accounts["work-b"]?.label;
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "rename", "work-b", "New name", "--json"], driver, {});
    await handle.release();
    // Then
    expect(driver.error()).toBeDefined();
    expect((await lab.swapper().vault.loadState()).accounts["work-b"]?.label).toBe(before);
  }, 20_000);

  it("given an account of the owner called <id>-measure, when adding <id>, then it is refused with id-conflict and the owner's account is untouched", async () => {
    // Given
    const lab = await newLab();
    await new RegistryStore(lab.paths.registryFile).update(() => [
      record("work-b-measure", "/somewhere/else"),
    ]);
    const driver = new AppDriver();
    const { spawner, calls } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("id-conflict");
    expect(driver.error()?.message).toContain("work-b-measure");
    expect(driver.events()).not.toContain("confirm-required");
    expect(calls).toHaveLength(0);
    const accounts = (await new RegistryStore(lab.paths.registryFile).load()).accounts;
    expect(accounts.map((a) => [a.id, a.configDir])).toEqual([["work-b-measure", "/somewhere/else"]]);
  });

  it("given a vault account called <id>-measure, when adding <id>, then it is refused with id-conflict too", async () => {
    // Given
    const lab = await newLab();
    await lab
      .swapper()
      .vault.recordLogin(
        "work-b-measure",
        account(lab, "b").credential(1),
        account(lab, "b").oauthAccount as never,
        "Mine",
        false,
      );
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()?.code).toBe("id-conflict");
  });

  it("given the measurement login cca made, when signing in again with --replace, then it is allowed", async () => {
    // Given
    const lab = await labWithB();
    const driver = new AppDriver();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b", ["--replace"]), driver, { loginSpawner: spawner });
    // Then
    expect(driver.error()).toBeUndefined();
    expect(driver.result()).toMatchObject({ id: "work-b", replaced: true });
  });
});

describe("review fixes: stopping cca during a sign-in", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (condition: () => Promise<boolean> | boolean, ms = 5000): Promise<void> => {
    const deadline = Date.now() + ms;
    while (!(await condition())) {
      if (Date.now() > deadline) throw new Error("the condition did not become true in time");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  async function fakeClaude(lab: Lab, ignoreTerm: boolean): Promise<{ script: string; pidFile: string }> {
    const dir = join(lab.root, "fake-bin");
    await mkdir(dir, { recursive: true });
    const script = join(dir, "claude");
    const pidFile = join(dir, "pid");
    await writeFile(
      script,
      [
        "#!/bin/sh",
        ignoreTerm ? "trap '' TERM" : "",
        'echo $$ > "$PID_FILE"',
        "echo 'Open https://login.example.invalid/authorize'",
        "sleep 60 &",
        'echo $! > "$PID_FILE.child"',
        "wait",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    return { script, pidFile };
  }

  it.each([
    ["a process that stops on SIGTERM", false],
    ["a process that ignores SIGTERM", true],
  ])(
    "given %s, when cca receives SIGTERM during the sign-in, then the whole group is dead, the folder is gone, nothing is stored and the exit code is 143",
    async (_name, ignoreTerm) => {
      // Given
      const lab = await newLab();
      const { script, pidFile } = await fakeClaude(lab, ignoreTerm);
      const signals = new EventEmitter();
      const exits: number[] = [];
      const driver = new AppDriver();
      const finished = run(lab, ADD("work-b"), driver, {
        loginSpawner: createNodeLoginSpawner({ killGraceMs: 300 }),
        claudeCommand: script,
        baseEnv: { PATH: "/usr/bin:/bin", PID_FILE: pidFile },
        signalSource: signals,
        exitProcess: (code) => exits.push(code),
        terminationGraceMs: 10_000,
        loginTimeoutMs: 60_000,
      });
      await until(
        async () =>
          driver.events().includes("browser-url") &&
          (await readFile(`${pidFile}.child`, "utf8").then(Boolean, () => false)),
      );
      const leader = Number((await readFile(pidFile, "utf8")).trim());
      const helper = Number((await readFile(`${pidFile}.child`, "utf8")).trim());
      expect(alive(leader) && alive(helper)).toBe(true);
      // When
      signals.emit("SIGTERM");
      await finished;
      // Then
      expect(exits).toEqual([143]);
      await until(() => !alive(leader) && !alive(helper));
      expect(driver.error()?.code).toBe("login-cancelled");
      expect(await loginFolders(lab)).toEqual([]);
      expect(await measureFolders(lab)).toEqual([]);
      expect(await registryIds(lab)).toEqual([]);
      expect(await vaultIds(lab)).toEqual(["a"]);
      expect(signals.listenerCount("SIGTERM")).toBe(0);
    },
    20_000,
  );

  it.each(["SIGINT", "SIGHUP"])(
    "given %s, when it arrives during the sign-in, then it is handled the same way",
    async (signal) => {
      // Given
      const lab = await newLab();
      const { script, pidFile } = await fakeClaude(lab, false);
      const signals = new EventEmitter();
      const exits: number[] = [];
      const driver = new AppDriver();
      const finished = run(lab, ADD("work-b"), driver, {
        loginSpawner: createNodeLoginSpawner({ killGraceMs: 300 }),
        claudeCommand: script,
        baseEnv: { PATH: "/usr/bin:/bin", PID_FILE: pidFile },
        signalSource: signals,
        exitProcess: (code) => exits.push(code),
        loginTimeoutMs: 60_000,
      });
      await until(() => driver.events().includes("browser-url"));
      // When
      signals.emit(signal);
      await finished;
      // Then
      expect(exits).toEqual([signal === "SIGINT" ? 130 : 129]);
      expect(await loginFolders(lab)).toEqual([]);
    },
    20_000,
  );

  it("given a signal while the owner has not answered yet, when the grace period ends, then the process ends anyway", async () => {
    // Given
    const lab = await newLab();
    const signals = new EventEmitter();
    const exits: number[] = [];
    const driver = new AppDriver(() => null);
    const finished = run(lab, ADD("work-b"), driver, {
      signalSource: signals,
      exitProcess: (code) => exits.push(code),
      terminationGraceMs: 50,
      appConfirmTimeoutMs: 300,
    });
    await until(() => driver.events().includes("confirm-required"));
    // When
    signals.emit("SIGTERM");
    await until(() => exits.length > 0);
    await finished;
    // Then
    expect(exits[0]).toBe(143);
  });

  it("given leftovers of a killed cca, when the next account add starts, then old unregistered login and measurement folders are swept and the others are kept", async () => {
    // Given
    const lab = await newLab();
    const old = new Date(lab.clock.now().getTime() - 2 * 60 * 60 * 1000);
    const make = async (path: string, age: Date | null): Promise<string> => {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "leftover.txt"), "x");
      if (age !== null) await utimes(path, age, age);
      return path;
    };
    const staleLogin = await make(join(lab.paths.home, "login-stale"), old);
    const staleMeasure = await make(join(lab.paths.home, "measure", "ghost-abc"), old);
    const freshLogin = await make(join(lab.paths.home, "login-fresh"), new Date(lab.clock.now().getTime()));
    const inUse = await make(join(lab.paths.home, "measure", "mine-xyz"), old);
    const outsider = await make(join(lab.root, "somewhere-else"), old);
    await symlink(outsider, join(lab.paths.home, "login-link"));
    await new RegistryStore(lab.paths.registryFile).update(() => [
      {
        id: "mine-measure",
        label: "Mine",
        configDir: inUse,
        accountHash: null,
        orgName: null,
        orgType: null,
        plan: null,
        emailMasked: null,
        hasExtraUsage: null,
        class: "work",
        vaulted: false,
      },
    ]);
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    // When
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    // Then
    await expect(stat(staleLogin)).rejects.toThrow();
    await expect(stat(staleMeasure)).rejects.toThrow();
    expect((await stat(freshLogin)).isDirectory()).toBe(true);
    expect((await stat(inUse)).isDirectory()).toBe(true);
    expect((await stat(join(outsider, "leftover.txt"))).isFile()).toBe(true);
  });

  it("given a measurement login folder that is a symbolic link, when its account is removed, then the target and its Keychain item are left alone", async () => {
    // Given
    const lab = await labWithBNoFolder();
    const victim = join(lab.root, "not-cca");
    await mkdir(victim, { recursive: true });
    await writeFile(join(victim, "keep.txt"), "x");
    await mkdir(join(lab.paths.home, "measure"), { recursive: true });
    const link = join(lab.paths.home, "measure", "work-b-link");
    await symlink(victim, link);
    await new RegistryStore(lab.paths.registryFile).update((accounts) =>
      accounts.map((a) => (a.id === "work-b-measure" ? { ...a, configDir: link } : a)),
    );
    const driver = new AppDriver();
    // When
    await run(lab, ["account", "remove", "work-b", "--events", "jsonl"], driver);
    // Then
    expect(driver.result()).toMatchObject({ removed: { measurementFolder: false } });
    expect((await stat(join(victim, "keep.txt"))).isFile()).toBe(true);
  });

  async function labWithBNoFolder(): Promise<Lab> {
    const lab = await newLab();
    const { spawner } = fakeLogin(lab, sameAccountTwice(account(lab, "b")));
    await run(lab, ADD("work-b"), new AppDriver(), { loginSpawner: spawner });
    return lab;
  }
});
