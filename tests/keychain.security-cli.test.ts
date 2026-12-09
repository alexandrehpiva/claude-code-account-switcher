import { describe, expect, it } from "vitest";
import { MAX_CHUNK_BYTES, MAX_SECRET_BYTES, splitSecret } from "../src/keychain/chunking.js";
import { KeychainError } from "../src/keychain/errors.js";
import type { ProcessResult, ProcessRunner } from "../src/keychain/process-runner.js";
import {
  parseModificationDate,
  SECURITY_STDIN_LINE_LIMIT,
  SecurityCliKeychain,
} from "../src/keychain/security-cli-keychain.js";
import { FakeSecurityRunner } from "./keychain-fake-security.js";

const ACCOUNT = "mac-user";
const SERVICE = "claude-accounts.account-x";
const SLOT = "Claude Code-credentials";
const SECRET = JSON.stringify({
  claudeAiOauth: { accessToken: "FAKE-SECRET-ACCESS", refreshToken: "FAKE-SECRET-REFRESH" },
});

describe("SecurityCliKeychain: the secret never goes in argv", () => {
  it("given a secret write, when writing, then no argv contains the secret or its hex, and the write uses security -i with stdin", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    // When
    await keychain.write(SERVICE, ACCOUNT, SECRET);
    await keychain.read(SERVICE, ACCOUNT);
    await keychain.exists(SERVICE, ACCOUNT);
    await keychain.delete(SERVICE, ACCOUNT);
    // Then
    const secretHex = Buffer.from(SECRET, "utf8").toString("hex");
    expect(runner.calls.length).toBeGreaterThan(3);
    for (const call of runner.calls) {
      expect(call.file).toBe("/usr/bin/security");
      const joined = call.args.join(" ");
      expect(joined).not.toContain("FAKE-SECRET");
      expect(joined).not.toContain(secretHex);
    }
    const writes = runner.calls.filter((call) => call.args[0] === "-i");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args).toEqual(["-i"]);
    expect(writes[0]?.input).toContain("add-generic-password -U");
    const storedHex = Buffer.from(Buffer.from(SECRET, "utf8").toString("base64"), "utf8").toString("hex");
    expect(writes[0]?.input).toContain(storedHex);
    expect(writes[0]?.input).not.toContain("FAKE-SECRET");
  });

  it("given a ~28 KB secret in cca's vault, when writing, then it is split into -part-N items through stdin, with no secret in argv", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    const large = `FAKE-SECRET-${"y".repeat(28_000)}`;
    // When
    await keychain.write(SERVICE, ACCOUNT, large);
    // Then
    expect(runner.items.has(`${SERVICE}-part-1\u0000${ACCOUNT}`)).toBe(true);
    expect(runner.items.has(`${SERVICE}-part-15\u0000${ACCOUNT}`)).toBe(true);
    for (const call of runner.calls) {
      expect(call.args.join(" ")).not.toContain("FAKE-SECRET");
      expect(call.args.join(" ")).not.toContain(Buffer.from("FAKE-SECRET").toString("hex"));
      expect((call.input ?? "").length).toBeLessThanOrEqual(SECURITY_STDIN_LINE_LIMIT);
    }
    expect(await keychain.read(SERVICE, ACCOUNT)).toBe(large);
  });

  it("given a cca secret that shrinks, when rewriting, then it deletes the leftover parts", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    await keychain.write(SERVICE, ACCOUNT, "x".repeat(MAX_CHUNK_BYTES * 5));
    // When
    await keychain.write(SERVICE, ACCOUNT, "short");
    // Then
    expect(runner.items.has(`${SERVICE}-part-1\u0000${ACCOUNT}`)).toBe(false);
    expect(await keychain.read(SERVICE, ACCOUNT)).toBe("short");
    await keychain.delete(SERVICE, ACCOUNT);
    expect(runner.items.size).toBe(0);
  });

  it("given a small credential in the Claude Code slot, when writing, then it uses a single item through stdin", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    // When
    await keychain.write(SLOT, ACCOUNT, SECRET);
    // Then
    expect([...runner.items.keys()]).toEqual([`${SLOT}\u0000${ACCOUNT}`]);
    expect(runner.calls.some((call) => call.args[0] === "add-generic-password")).toBe(false);
  });

  it("given a ~28 KB credential in the Claude Code slot, when writing, then it is a single item, through argv like Claude Code itself", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    const large = `FAKE-SECRET-${"y".repeat(28_000)}`;
    // When
    await keychain.write(SLOT, ACCOUNT, large);
    // Then
    expect([...runner.items.keys()]).toEqual([`${SLOT}\u0000${ACCOUNT}`]);
    expect(await keychain.read(SLOT, ACCOUNT)).toBe(large);
    const argvWrites = runner.calls.filter((call) => call.args[0] === "add-generic-password");
    expect(argvWrites).toHaveLength(1);
    expect(argvWrites[0]?.args).toContain("-X");
    expect(argvWrites[0]?.args.join(" ")).not.toContain("FAKE-SECRET");
  });

  it("given a slot with Claude Code overflow, when reading or writing, then it refuses without changing anything", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    runner.items.set(`${SLOT}\u0000${ACCOUNT}`, "header");
    runner.items.set(`${SLOT}-overflow-a\u0000${ACCOUNT}`, "section");
    // When / Then
    await expect(keychain.read(SLOT, ACCOUNT)).rejects.toBeInstanceOf(KeychainError);
    await expect(keychain.write(SLOT, ACCOUNT, SECRET)).rejects.toBeInstanceOf(KeychainError);
    expect(runner.items.get(`${SLOT}\u0000${ACCOUNT}`)).toBe("header");
  });

  it("given a service name with quotes, when writing, then it refuses before building the command", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    // When / Then
    await expect(keychain.write('bad" -s "x', ACCOUNT, SECRET)).rejects.toBeInstanceOf(KeychainError);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("SecurityCliKeychain: failures do not leak the secret", () => {
  it("given a security that fails on write, when writing, then the error does not contain the secret", async () => {
    // Given
    const failing: ProcessRunner = {
      async run(): Promise<ProcessResult> {
        return { exitCode: 1, stdout: "", stderr: `error with ${SECRET}` };
      },
    };
    const keychain = new SecurityCliKeychain(failing);
    // When
    const error = await keychain.write(SERVICE, ACCOUNT, SECRET).catch((caught: unknown) => caught);
    // Then
    expect(error).toBeInstanceOf(KeychainError);
    expect(String((error as Error).message)).not.toContain("FAKE-SECRET");
  });

  it("given a security that returns 0 but does not store, when writing, then the readback detects it and the error does not contain the secret", async () => {
    // Given
    const dropping: ProcessRunner = {
      async run(_file, args): Promise<ProcessResult> {
        if (args[0] === "find-generic-password") {
          return { exitCode: 44, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const keychain = new SecurityCliKeychain(dropping);
    // When
    const error = await keychain.write(SERVICE, ACCOUNT, SECRET).catch((caught: unknown) => caught);
    // Then
    expect(error).toBeInstanceOf(KeychainError);
    expect(String((error as Error).message)).not.toContain("FAKE-SECRET");
  });

  it("given a secret above the limit, when splitting, then it refuses without quoting the value", () => {
    // Given
    const tooLarge = `FAKE-SECRET-${"z".repeat(MAX_SECRET_BYTES)}`;
    // When / Then
    expect(() => splitSecret(tooLarge)).toThrow(KeychainError);
    try {
      splitSecret(tooLarge);
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("FAKE-SECRET");
    }
  });

  it("given an unexpected exit code on read, when reading, then it throws a KeychainError with only the code", async () => {
    // Given
    const broken: ProcessRunner = {
      async run(): Promise<ProcessResult> {
        return { exitCode: 36, stdout: "", stderr: "user interaction is not allowed" };
      },
    };
    // When
    const error = await new SecurityCliKeychain(broken)
      .read(SERVICE, ACCOUNT)
      .catch((caught: unknown) => caught);
    // Then
    expect(error).toBeInstanceOf(KeychainError);
    expect(String((error as Error).message)).toContain("36");
  });
});

describe("item modification time", () => {
  it("given attributes in the security format, when parsed, then it returns the UTC time", () => {
    // Given
    const attributes = '    "mdat"<timedate>=0x3230323631323037323334383030 5A00  "20261207234800Z\\000"\n';
    // When / Then
    expect(parseModificationDate(attributes)?.toISOString()).toBe("2026-12-07T23:48:00.000Z");
  });

  it("given output without the attribute or malformed, when parsed, then undefined", () => {
    expect(parseModificationDate("nothing here")).toBeUndefined();
    expect(parseModificationDate('"mdat"<timedate>=0x00  "2026xx07234800Z"')).toBeUndefined();
  });

  it("given an item stored in the emulator, when asking modifiedAt, then it returns the time from the attributes", async () => {
    // Given
    const keychain = new SecurityCliKeychain(new FakeSecurityRunner());
    await keychain.write(SERVICE, ACCOUNT, "x");
    // When / Then
    expect((await keychain.modifiedAt(SERVICE, ACCOUNT))?.toISOString()).toBe("2026-12-07T23:48:00.000Z");
    expect(await keychain.modifiedAt("missing", ACCOUNT)).toBeUndefined();
  });
});
