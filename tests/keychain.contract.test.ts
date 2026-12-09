import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KeychainPort } from "../src/core/types.js";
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
    name: "SecurityCliKeychain (emulador do security)",
    create: async () => ({
      keychain: new SecurityCliKeychain(new FakeSecurityRunner()),
      service: "cca-contract-test-fake",
      cleanup: async () => {},
    }),
  },
];

// Contrato contra o Keychain real: só com a variável ligada pelo dono, e só com serviço de teste aleatório.
if (process.env.CCA_RUN_REAL_KEYCHAIN_CONTRACT === "1") {
  backends.push({
    name: "SecurityCliKeychain (Keychain real, serviço de teste)",
    create: async () => {
      const keychain = new SecurityCliKeychain();
      const service = `cca-contract-test-${randomBytes(6).toString("hex")}`;
      return { keychain, service, cleanup: () => keychain.delete(service, ACCOUNT) };
    },
  });
}

describe.each(backends)("contrato de cofre: $name", (backend) => {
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

  it("dado item inexistente, quando lê e consulta, então devolve undefined e false", async () => {
    // Given
    const { keychain, service } = await setup();
    // When / Then
    expect(await keychain.read(service, ACCOUNT)).toBeUndefined();
    expect(await keychain.exists(service, ACCOUNT)).toBe(false);
  });

  it("dado segredo gravado, quando lê, então devolve o mesmo valor e o item existe", async () => {
    // Given
    const { keychain, service } = await setup();
    const secret = JSON.stringify({ claudeAiOauth: { accessToken: "fictício-1", subscriptionType: "pro" } });
    // When
    await keychain.write(service, ACCOUNT, secret);
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe(secret);
    expect(await keychain.exists(service, ACCOUNT)).toBe(true);
  });

  it("dado item existente, quando grava de novo, então atualiza em vez de duplicar", async () => {
    // Given
    const { keychain, service } = await setup();
    await keychain.write(service, ACCOUNT, "primeiro");
    // When
    await keychain.write(service, ACCOUNT, "segundo");
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe("segundo");
  });

  it("dado segredo grande (exige transbordo), quando grava e lê, então volta inteiro; ao encolher, não sobra resto", async () => {
    // Given
    const { keychain, service } = await setup();
    const large = `${"é".repeat(1000)}${"x".repeat(3000)}`;
    // When
    await keychain.write(service, ACCOUNT, large);
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe(large);
    // When: encolhe
    await keychain.write(service, ACCOUNT, "curto");
    // Then
    expect(await keychain.read(service, ACCOUNT)).toBe("curto");
  });

  it("dado item gravado, quando remove, então some, e remover de novo não falha", async () => {
    // Given
    const { keychain, service } = await setup();
    await keychain.write(service, ACCOUNT, "valor");
    // When
    await keychain.delete(service, ACCOUNT);
    await keychain.delete(service, ACCOUNT);
    // Then
    expect(await keychain.exists(service, ACCOUNT)).toBe(false);
    expect(await keychain.read(service, ACCOUNT)).toBeUndefined();
  });

  it("dado duas contas no mesmo serviço, quando grava em uma, então a outra não muda", async () => {
    // Given
    const { keychain, service } = await setup();
    // When
    await keychain.write(service, "usuario-a", "A");
    await keychain.write(service, "usuario-b", "B");
    // Then
    expect(await keychain.read(service, "usuario-a")).toBe("A");
    expect(await keychain.read(service, "usuario-b")).toBe("B");
    await keychain.delete(service, "usuario-a");
    await keychain.delete(service, "usuario-b");
  });
});
