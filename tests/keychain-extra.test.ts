import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createKeychain } from "../src/keychain/factory.js";
import { FileKeychain } from "../src/keychain/file-keychain.js";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "../src/keychain/process-runner.js";
import {
  CLAUDE_OVERFLOW_SUFFIX,
  isOwnService,
  parseModificationDate,
  SECURITY_BINARY,
  SECURITY_STDIN_LINE_LIMIT,
  SecurityCliKeychain,
} from "../src/keychain/security-cli-keychain.js";
import { FakeSecurityRunner } from "./keychain-fake-security.js";

const ACCOUNT = "mac-user";
const OWN = "claude-accounts.account-x";
const SLOT = "Claude Code-credentials";

/** Runner that answers every call with the next scripted result and records what was asked. */
class ScriptedRunner implements ProcessRunner {
  readonly calls: { args: readonly string[]; input: string | undefined }[] = [];
  constructor(private readonly script: (args: readonly string[]) => Partial<ProcessResult>) {}
  async run(_file: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ args: [...args], input: options?.input });
    return { exitCode: 0, stdout: "", stderr: "", ...this.script(args) };
  }
}

describe("FileKeychain (lab backend)", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cca-fk-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("given a missing item, when reading, checking and asking the time, then it is undefined/false", async () => {
    // Given
    const keychain = new FileKeychain(join(dir, "kc"));

    // When / Then
    expect(await keychain.read("svc", "acct")).toBeUndefined();
    expect(await keychain.exists("svc", "acct")).toBe(false);
    expect(await keychain.modifiedAt("svc", "acct")).toBeUndefined();
  });

  it("given a written item, when reading it, then the value, existence and a recent mtime are visible and the file is private", async () => {
    // Given
    const keychain = new FileKeychain(join(dir, "kc"));

    // When
    await keychain.write("svc", "acct", "fake-secret");

    // Then
    expect(await keychain.read("svc", "acct")).toBe("fake-secret");
    expect(await keychain.exists("svc", "acct")).toBe(true);
    expect(Date.now() - ((await keychain.modifiedAt("svc", "acct"))?.getTime() ?? 0)).toBeLessThan(60_000);
    const [file] = await readdir(join(dir, "kc"));
    expect((await stat(join(dir, "kc", file ?? ""))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "kc"))).mode & 0o777).toBe(0o700);
  });

  it("given an existing item, when overwriting and deleting, then the new value replaces it and deleting twice is harmless", async () => {
    // Given
    const keychain = new FileKeychain(join(dir, "kc"));
    await keychain.write("svc", "acct", "one");

    // When
    await keychain.write("svc", "acct", "two");
    const after = await keychain.read("svc", "acct");
    await keychain.delete("svc", "acct");
    await keychain.delete("svc", "acct");

    // Then
    expect(after).toBe("two");
    expect(await keychain.exists("svc", "acct")).toBe(false);
    expect((await readdir(join(dir, "kc"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("given the same account under different services, when writing, then the items do not collide", async () => {
    // Given
    const keychain = new FileKeychain(join(dir, "kc"));

    // When
    await keychain.write("a", "x", "1");
    await keychain.write("b", "x", "2");

    // Then
    expect(await keychain.read("a", "x")).toBe("1");
    expect(await keychain.read("b", "x")).toBe("2");
  });

  it("given the store path occupied by a file, when reading or checking, then non-ENOENT errors propagate", async () => {
    // Given
    const blocker = join(dir, "blocker");
    await writeFile(blocker, "x", "utf8");
    const keychain = new FileKeychain(join(blocker, "kc"));

    // When / Then (ENOTDIR is not "missing")
    await expect(keychain.read("svc", "acct")).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(keychain.exists("svc", "acct")).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(keychain.modifiedAt("svc", "acct")).rejects.toMatchObject({ code: "ENOTDIR" });
    await expect(keychain.write("svc", "acct", "v")).rejects.toBeDefined();
  });

  it("given the environment, when creating a keychain, then the file backend is used for 'file' and the folder defaults inside CCA_HOME", async () => {
    // When
    const selection = createKeychain({ CCA_HOME: dir, CCA_KEYCHAIN_BACKEND: "file", CCA_USER_HOME: dir });
    await selection.keychain.write("svc", "acct", "v");

    // Then
    expect(selection.backend).toBe("file");
    expect(await readdir(join(dir, "lab-keychain"))).toHaveLength(1);
    expect(createKeychain({ CCA_HOME: dir, CCA_USER_HOME: dir }, "macos").backend).toBe("keychain");
  });
});

describe("SecurityCliKeychain error handling (command construction, injected runner)", () => {
  it("given names with quotes, backslashes, control characters or nothing, when using the keychain, then it refuses before running anything", async () => {
    // Given
    const runner = new ScriptedRunner(() => ({}));
    const keychain = new SecurityCliKeychain(runner);

    // When / Then
    await expect(keychain.exists('bad"name', ACCOUNT)).rejects.toThrow(
      /service contains a disallowed character/,
    );
    await expect(keychain.exists(OWN, "back\\slash")).rejects.toThrow(
      /account contains a disallowed character/,
    );
    await expect(keychain.read("tab\tname", ACCOUNT)).rejects.toThrow(/disallowed/);
    await expect(keychain.write("", ACCOUNT, "x")).rejects.toThrow(/service is empty/);
    await expect(keychain.delete(OWN, "\u007f")).rejects.toThrow(/disallowed/);
    await expect(keychain.modifiedAt(OWN, "")).rejects.toThrow(/account is empty/);
    expect(runner.calls).toEqual([]);
  });

  it("given security failing with an unexpected code, when reading, checking and deleting, then the error carries the code but never the output", async () => {
    // Given
    const runner = new ScriptedRunner(() => ({ exitCode: 9, stdout: "LEAKY-OUTPUT", stderr: "LEAKY-ERR" }));
    const keychain = new SecurityCliKeychain(runner);

    // When / Then
    await expect(keychain.read(OWN, ACCOUNT)).rejects.toThrow(
      "failed to read item claude-accounts.account-x from the vault (code 9)",
    );
    await expect(keychain.exists(OWN, ACCOUNT)).rejects.toThrow(
      "failed to query item claude-accounts.account-x in the vault (code 9)",
    );
    await expect(keychain.delete(OWN, ACCOUNT)).rejects.toThrow(
      "failed to remove item claude-accounts.account-x from the vault (code 9)",
    );
    await expect(keychain.exists(OWN, ACCOUNT)).rejects.not.toThrow(/LEAKY/);
  });

  it("given security -i failing, when writing an own item, then it reports the write failure", async () => {
    // Given
    const runner = new ScriptedRunner((args) => (args[0] === "-i" ? { exitCode: 1 } : {}));

    // When / Then
    await expect(new SecurityCliKeychain(runner).write(OWN, ACCOUNT, "x")).rejects.toThrow(
      "failed to write item claude-accounts.account-x to the vault (code 1)",
    );
  });

  it("given a read that returns something else than what was written, when writing, then the readback check fails", async () => {
    // Given
    const runner = new ScriptedRunner((args) =>
      args.includes("-w") ? { stdout: Buffer.from("different").toString("base64") } : {},
    );

    // When / Then
    await expect(new SecurityCliKeychain(runner).write(OWN, ACCOUNT, "wanted")).rejects.toThrow(
      /readback of item claude-accounts.account-x does not match/,
    );
  });

  it("given a slot secret too long for the stdin line, when writing, then it goes in argv and a failing exit code is reported", async () => {
    // Given
    const secret = "x".repeat(SECURITY_STDIN_LINE_LIMIT);
    const runner = new ScriptedRunner((args) =>
      args[0] === "add-generic-password" ? { exitCode: 5 } : { exitCode: 44 },
    );

    // When
    const result = new SecurityCliKeychain(runner).write(SLOT, ACCOUNT, secret);

    // Then
    await expect(result).rejects.toThrow(
      "failed to write item Claude Code-credentials to the vault (code 5)",
    );
    expect(runner.calls.some((call) => call.args[0] === "add-generic-password")).toBe(true);
  });

  it("given a short slot secret, when writing, then it goes through stdin and reads back", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);

    // When
    await keychain.write(SLOT, ACCOUNT, "short");

    // Then
    expect(await keychain.read(SLOT, ACCOUNT)).toBe("short");
    expect(runner.calls.some((call) => call.args[0] === "-i")).toBe(true);
  });

  it("given Claude Code's overflow item next to the slot, when reading or writing the slot, then it refuses without changing anything", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    runner.items.set(`${SLOT}${CLAUDE_OVERFLOW_SUFFIX}\u0000${ACCOUNT}`, "part");
    const keychain = new SecurityCliKeychain(runner);

    // When / Then
    await expect(keychain.read(SLOT, ACCOUNT)).rejects.toThrow(/overflow format/);
    await expect(keychain.write(SLOT, ACCOUNT, "x")).rejects.toThrow(/overflow format/);
    expect(runner.calls.every((call) => call.args[0] !== "-i")).toBe(true);
  });

  it("given a read without trailing newline, when reading the slot, then the value is returned as is", async () => {
    // Given
    const runner = new ScriptedRunner((args) =>
      args.includes("-w") ? { stdout: "no-newline" } : { exitCode: 44 },
    );

    // When / Then
    expect(await new SecurityCliKeychain(runner).read(SLOT, ACCOUNT)).toBe("no-newline");
  });

  it("given an own item stored in several parts, when deleting and reading, then every part is walked and removed", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    const big = "y".repeat(9000);
    await keychain.write(OWN, ACCOUNT, big);
    expect(await keychain.read(OWN, ACCOUNT)).toBe(big);

    // When
    await keychain.delete(OWN, ACCOUNT);

    // Then
    expect(runner.items.size).toBe(0);
  });

  it("given a shrinking secret, when rewriting, then the leftover parts are deleted", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    await keychain.write(OWN, ACCOUNT, "y".repeat(9000));
    const before = runner.items.size;

    // When
    await keychain.write(OWN, ACCOUNT, "tiny");

    // Then
    expect(before).toBeGreaterThan(1);
    expect(runner.items.size).toBe(1);
  });

  it("given exists answering with another failure code, when asking modifiedAt, then it is simply undefined", async () => {
    const runner = new ScriptedRunner(() => ({ exitCode: 3 }));
    expect(await new SecurityCliKeychain(runner).modifiedAt(OWN, ACCOUNT)).toBeUndefined();
  });

  it("given service names, when classifying, then only cca's own prefixes are multi-part", () => {
    expect(isOwnService("claude-accounts.x")).toBe(true);
    expect(isOwnService("cca-contract-test-x")).toBe(true);
    expect(isOwnService(SLOT)).toBe(false);
    expect(SECURITY_BINARY).toBe("/usr/bin/security");
  });

  it("given malformed modification attributes, when parsing, then each malformation yields undefined", () => {
    const prefix = '    "mdat"<timedate>=0x00 ';
    expect(parseModificationDate(`${prefix}no-quote`)).toBeUndefined();
    expect(parseModificationDate(`${prefix}"2026120723480Z"`)).toBeUndefined();
    expect(parseModificationDate(`${prefix}"20261207234800X"`)).toBeUndefined();
    expect(parseModificationDate(`${prefix}"20261307234800Z"`)).toBeUndefined();
    expect(parseModificationDate(`${prefix}"20261207234800Z\\000"`)?.toISOString()).toBe(
      "2026-12-07T23:48:00.000Z",
    );
    expect(parseModificationDate(`${prefix}"20261207234800Z`)?.toISOString()).toBe(
      "2026-12-07T23:48:00.000Z",
    );
  });
});
