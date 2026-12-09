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

const ACCOUNT = "usuario-mac";
const SERVICE = "claude-accounts.conta-x";
const SLOT = "Claude Code-credentials";
const SECRET = JSON.stringify({
  claudeAiOauth: { accessToken: "SEGREDO-FICTICIO-ACESSO", refreshToken: "SEGREDO-FICTICIO-RENOVACAO" },
});

describe("SecurityCliKeychain: o segredo nunca vai em argv", () => {
  it("dado escrita de segredo, quando grava, então nenhum argv contém o segredo nem o hex dele, e a escrita usa security -i com stdin", async () => {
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
      expect(joined).not.toContain("SEGREDO-FICTICIO");
      expect(joined).not.toContain(secretHex);
    }
    const writes = runner.calls.filter((call) => call.args[0] === "-i");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.args).toEqual(["-i"]);
    expect(writes[0]?.input).toContain("add-generic-password -U");
    const storedHex = Buffer.from(Buffer.from(SECRET, "utf8").toString("base64"), "utf8").toString("hex");
    expect(writes[0]?.input).toContain(storedHex);
    expect(writes[0]?.input).not.toContain("SEGREDO-FICTICIO");
  });

  it("dado segredo do cofre do cca de ~28 KB, quando grava, então parte em itens -part-N pelo stdin, sem segredo em argv", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    const large = `SEGREDO-FICTICIO-${"y".repeat(28_000)}`;
    // When
    await keychain.write(SERVICE, ACCOUNT, large);
    // Then
    expect(runner.items.has(`${SERVICE}-part-1\u0000${ACCOUNT}`)).toBe(true);
    expect(runner.items.has(`${SERVICE}-part-15\u0000${ACCOUNT}`)).toBe(true);
    for (const call of runner.calls) {
      expect(call.args.join(" ")).not.toContain("SEGREDO-FICTICIO");
      expect(call.args.join(" ")).not.toContain(Buffer.from("SEGREDO-FICTICIO").toString("hex"));
      expect((call.input ?? "").length).toBeLessThanOrEqual(SECURITY_STDIN_LINE_LIMIT);
    }
    expect(await keychain.read(SERVICE, ACCOUNT)).toBe(large);
  });

  it("dado segredo do cca que encolhe, quando regrava, então apaga as partes que sobraram", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    await keychain.write(SERVICE, ACCOUNT, "x".repeat(MAX_CHUNK_BYTES * 5));
    // When
    await keychain.write(SERVICE, ACCOUNT, "curto");
    // Then
    expect(runner.items.has(`${SERVICE}-part-1\u0000${ACCOUNT}`)).toBe(false);
    expect(await keychain.read(SERVICE, ACCOUNT)).toBe("curto");
    await keychain.delete(SERVICE, ACCOUNT);
    expect(runner.items.size).toBe(0);
  });

  it("dado credencial pequena no slot do Claude Code, quando grava, então usa um item só pelo stdin", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    // When
    await keychain.write(SLOT, ACCOUNT, SECRET);
    // Then
    expect([...runner.items.keys()]).toEqual([`${SLOT}\u0000${ACCOUNT}`]);
    expect(runner.calls.some((call) => call.args[0] === "add-generic-password")).toBe(false);
  });

  it("dado credencial de ~28 KB no slot do Claude Code, quando grava, então um item só, por argv como o próprio Claude Code", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    const large = `SEGREDO-FICTICIO-${"y".repeat(28_000)}`;
    // When
    await keychain.write(SLOT, ACCOUNT, large);
    // Then
    expect([...runner.items.keys()]).toEqual([`${SLOT}\u0000${ACCOUNT}`]);
    expect(await keychain.read(SLOT, ACCOUNT)).toBe(large);
    const argvWrites = runner.calls.filter((call) => call.args[0] === "add-generic-password");
    expect(argvWrites).toHaveLength(1);
    expect(argvWrites[0]?.args).toContain("-X");
    expect(argvWrites[0]?.args.join(" ")).not.toContain("SEGREDO-FICTICIO");
  });

  it("dado slot com transbordo do Claude Code, quando lê ou grava, então recusa sem alterar nada", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    runner.items.set(`${SLOT}\u0000${ACCOUNT}`, "cabecalho");
    runner.items.set(`${SLOT}-overflow-a\u0000${ACCOUNT}`, "secao");
    // When / Then
    await expect(keychain.read(SLOT, ACCOUNT)).rejects.toBeInstanceOf(KeychainError);
    await expect(keychain.write(SLOT, ACCOUNT, SECRET)).rejects.toBeInstanceOf(KeychainError);
    expect(runner.items.get(`${SLOT}\u0000${ACCOUNT}`)).toBe("cabecalho");
  });

  it("dado nome de serviço com aspas, quando grava, então recusa antes de montar o comando", async () => {
    // Given
    const runner = new FakeSecurityRunner();
    const keychain = new SecurityCliKeychain(runner);
    // When / Then
    await expect(keychain.write('ruim" -s "x', ACCOUNT, SECRET)).rejects.toBeInstanceOf(KeychainError);
    expect(runner.calls).toHaveLength(0);
  });
});

describe("SecurityCliKeychain: falhas não vazam o segredo", () => {
  it("dado security que falha na escrita, quando grava, então o erro não contém o segredo", async () => {
    // Given
    const failing: ProcessRunner = {
      async run(): Promise<ProcessResult> {
        return { exitCode: 1, stdout: "", stderr: `erro com ${SECRET}` };
      },
    };
    const keychain = new SecurityCliKeychain(failing);
    // When
    const error = await keychain.write(SERVICE, ACCOUNT, SECRET).catch((caught: unknown) => caught);
    // Then
    expect(error).toBeInstanceOf(KeychainError);
    expect(String((error as Error).message)).not.toContain("SEGREDO-FICTICIO");
  });

  it("dado security que devolve 0 mas não grava, quando grava, então a releitura detecta e o erro não contém o segredo", async () => {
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
    expect(String((error as Error).message)).not.toContain("SEGREDO-FICTICIO");
  });

  it("dado segredo acima do limite, quando divide, então recusa sem citar o valor", () => {
    // Given
    const tooLarge = `SEGREDO-FICTICIO-${"z".repeat(MAX_SECRET_BYTES)}`;
    // When / Then
    expect(() => splitSecret(tooLarge)).toThrow(KeychainError);
    try {
      splitSecret(tooLarge);
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("SEGREDO-FICTICIO");
    }
  });

  it("dado exit code inesperado na leitura, quando lê, então lança KeychainError só com o código", async () => {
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

describe("data de modificação do item", () => {
  it("dado atributos no formato do security, quando interpreta, então devolve a data UTC", () => {
    // Given
    const attributes = '    "mdat"<timedate>=0x3230323631323037323334383030 5A00  "20261207234800Z\\000"\n';
    // When / Then
    expect(parseModificationDate(attributes)?.toISOString()).toBe("2026-12-07T23:48:00.000Z");
  });

  it("dado saída sem o atributo ou malformada, quando interpreta, então undefined", () => {
    expect(parseModificationDate("nada aqui")).toBeUndefined();
    expect(parseModificationDate('"mdat"<timedate>=0x00  "2026xx07234800Z"')).toBeUndefined();
  });

  it("dado item gravado no emulador, quando pergunta modifiedAt, então devolve a data dos atributos", async () => {
    // Given
    const keychain = new SecurityCliKeychain(new FakeSecurityRunner());
    await keychain.write(SERVICE, ACCOUNT, "x");
    // When / Then
    expect((await keychain.modifiedAt(SERVICE, ACCOUNT))?.toISOString()).toBe("2026-12-07T23:48:00.000Z");
    expect(await keychain.modifiedAt("inexistente", ACCOUNT)).toBeUndefined();
  });
});
