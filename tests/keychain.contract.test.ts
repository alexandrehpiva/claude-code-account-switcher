import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KeychainPort } from "../src/core/types.js";
import { CredentialsFileKeychain } from "../src/keychain/credentials-file-keychain.js";
import { FileKeychain } from "../src/keychain/file-keychain.js";
import { SecurityCliKeychain } from "../src/keychain/security-cli-keychain.js";
import { FakeSecurityRunner } from "./keychain-fake-security.js";

interface Backend {
  readonly name: string;
  readonly create: () => Promise<{ keychain: KeychainPort; service: string; cleanup: () => Promise<void> }>;
}

const ACCOUNT = "cca-test-user";

const backends: Backend[] = [
  {
    name: "FileKeychain",
    create: async () => {
      const directory = await mkdtemp(join(tmpdir(), "cca-keychain-"));
      return {
        keychain: new FileKeychain(directory),
        service: "cca-contract-test-file",
        cleanup: () => rm(directory, { recursive: true, force: true }),
      };
    },
  },
  {
    name: "CredentialsFileKeychain (Linux backend, vault service)",
    create: async () => {
      const directory = await mkdtemp(join(tmpdir(), "cca-keychain-"));
      return {
        keychain: new CredentialsFileKeychain({
          slotService: "Claude Code-credentials",
          slotFile: join(directory, "claude", ".credentials.json"),
          vaultDir: join(directory, "vault"),
        }),
        service: "cca-contract-test-linux",
        cleanup: () => rm(directory, { recursive: true, force: true }),
      };
    },
  },
  {
    name: "SecurityCliKeychain (security emulator)",
    create: async () => ({
      keychain: new SecurityCliKeychain(new FakeSecurityRunner()),
      service: "cca-contract-test-fake",
      cleanup: async () => {},
    }),
  },
];

// Contract against the real Keychain: only when you turn the variable on, and only with a random test service.
if (process.env.CCA_RUN_REAL_KEYCHAIN_CONTRACT === "1") {
  backends.push({
    name: "SecurityCliKeychain (real Keychain, test service)",
    create: async () => {
      const keychain = new SecurityCliKeychain();
      const service = `cca-contract-test-${randomBytes(6).toString("hex")}`;
      return { keychain, service, cleanup: () => keychain.delete(service, ACCOUNT) };
    },
  });
}

describe.each(backends)("vault contract: $name", (backend) => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setup() {
    const created = await backend.create();
    cleanups.push(created.cleanup);
    return created;
  }

  it("given a missing item, when reading and querying, then it returns undefined and false", async () => {
    // Given
    const { keychain, service } = await setup();
    // When / Then
    expect(await keychain.read(service, ACCOUNT)).toBeUndefined();
    expect(await keychain.exists(service, ACCOUNT)).toBe(false);
  });

  it("given a stored secret, when reading, then it returns the same value and the item exists", async () => {
    // Given
    const { keychain, service } = await setup();
    const secret = JSON.stringify({ claudeAiOauth: { accessToken: "fake-1", subscriptionType: "pro" } });
    // When
    await keychain.write(service, ACCOUNT, secret);
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe(secret);
    expect(await keychain.exists(service, ACCOUNT)).toBe(true);
  });

  it("given an existing item, when writing again, then it updates instead of duplicating", async () => {
    // Given
    const { keychain, service } = await setup();
    await keychain.write(service, ACCOUNT, "first");
    // When
    await keychain.write(service, ACCOUNT, "second");
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe("second");
  });

  it("given a large secret (needs multiple parts), when writing and reading, then it comes back whole; when it shrinks, nothing is left over", async () => {
    // Given
    const { keychain, service } = await setup();
    const large = `${"\u00e9".repeat(1000)}${"x".repeat(3000)}`;
    // When
    await keychain.write(service, ACCOUNT, large);
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe(large);
    // When: it shrinks
    await keychain.write(service, ACCOUNT, "short");
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe("short");
  });

  it("given a stored item, when removing, then it disappears, and removing again does not fail", async () => {
    // Given
    const { keychain, service } = await setup();
    await keychain.write(service, ACCOUNT, "value");
    // When
    await keychain.delete(service, ACCOUNT);
    await keychain.delete(service, ACCOUNT);
    // Then
    expect(await keychain.exists(service, ACCOUNT)).toBe(false);
    expect(await keychain.read(service, ACCOUNT)).toBeUndefined();
  });

  it("given two accounts on the same service, when writing to one, then the other is unchanged", async () => {
    // Given
    const { keychain, service } = await setup();
    // When
    await keychain.write(service, "user-a", "A");
    await keychain.write(service, "user-b", "B");
    // Then
    expect(await keychain.read(service, "user-a")).toBe("A");
    expect(await keychain.read(service, "user-b")).toBe("B");
    await keychain.delete(service, "user-a");
    await keychain.delete(service, "user-b");
  });
});
