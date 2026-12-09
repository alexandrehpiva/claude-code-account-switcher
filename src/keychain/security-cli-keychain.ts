import { joinChunks, MAX_PARTS, partName, splitSecret } from "./chunking.js";
import { KeychainError } from "./errors.js";
import type { KeychainWithModificationTime } from "./port.js";
import { nodeProcessRunner, type ProcessRunner } from "./process-runner.js";

export const SECURITY_BINARY = "/usr/bin/security";
/** Código de saída do `security` quando o item não existe (errSecItemNotFound). */
const EXIT_ITEM_NOT_FOUND = 44;
const MODIFICATION_ATTRIBUTE = '"mdat"<timedate>=';
/** Maior linha que o `security -i` aceita com folga (o corte observado fica perto de 4 KB). */
export const SECURITY_STDIN_LINE_LIMIT = 3900;
/** Prefixos dos itens do próprio cca: guardados em partes. Qualquer outro serviço (o slot do Claude Code) é item único. */
export const OWN_SERVICE_PREFIXES = ["claude-accounts.", "cca-contract-test-"] as const;
/** Transbordo do Claude Code: formato próprio dele (seções), que o cca não sabe reproduzir. */
export const CLAUDE_OVERFLOW_SUFFIX = "-overflow-a";

export function isOwnService(service: string): boolean {
  return OWN_SERVICE_PREFIXES.some((prefix) => service.startsWith(prefix));
}

/** Nomes que vão entre aspas no stdin do `security -i` não podem carregar aspas, barra ou controle. */
function assertSafeName(label: string, value: string): void {
  if (value.length === 0) {
    throw new KeychainError(`${label} vazio`);
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '"' || character === "\\" || code < 0x20 || code === 0x7f) {
      throw new KeychainError(`${label} com caractere não permitido`);
    }
  }
}

function stdinLine(account: string, service: string, hex: string): string {
  return `add-generic-password -U -a "${account}" -s "${service}" -X "${hex}"\n`;
}

function toHex(text: string): string {
  return Buffer.from(text, "utf8").toString("hex");
}

/**
 * Backend real: `/usr/bin/security`. Regras:
 * - itens do cca: escrita só por `security -i` lendo o comando pelo stdin, em partes (o segredo nunca vai em argv);
 * - item do slot do Claude Code: um item só; acima do limite de linha do `security -i`, argv como o próprio Claude Code;
 * - leitura por `find-generic-password -w`; existência e remoção só com nomes em argv;
 * - mensagens de erro nunca incluem o valor lido ou escrito.
 * O código real nunca é exercitado em teste automático contra itens do Claude Code (ver SPEC, regras 3 e 4).
 */
export class SecurityCliKeychain implements KeychainWithModificationTime {
  constructor(private readonly runner: ProcessRunner = nodeProcessRunner) {}

  async read(service: string, account: string): Promise<string | undefined> {
    if (!isOwnService(service)) {
      await this.refuseClaudeOverflow(service, account);
      return this.readSingle(service, account);
    }
    const main = await this.readSingle(service, account);
    if (main === undefined) {
      return undefined;
    }
    const chunks = [main];
    for (let index = 1; index < MAX_PARTS; index += 1) {
      const extra = await this.readSingle(partName(service, index), account);
      if (extra === undefined) {
        break;
      }
      chunks.push(extra);
    }
    return Buffer.from(joinChunks(chunks), "base64").toString("utf8");
  }

  async write(service: string, account: string, secret: string): Promise<void> {
    assertSafeName("serviço", service);
    assertSafeName("conta", account);
    if (isOwnService(service)) {
      await this.writeParts(service, account, secret);
    } else {
      await this.refuseClaudeOverflow(service, account);
      await this.writeSingleItem(service, account, secret);
    }
    // O `security -i` pode devolver código 0 mesmo com erro de comando: a releitura é a prova.
    const stored = await this.read(service, account);
    if (stored !== secret) {
      throw new KeychainError(`releitura do item ${service} não confere com o que foi gravado`);
    }
  }

  async delete(service: string, account: string): Promise<void> {
    await this.deleteSingle(service, account);
    if (isOwnService(service)) {
      for (let index = 1; index < MAX_PARTS; index += 1) {
        if (!(await this.deleteSingle(partName(service, index), account))) {
          break;
        }
      }
    }
  }

  /** Itens do cca: base64 em partes pequenas, sempre por `security -i` (o segredo nunca vai em argv). */
  private async writeParts(service: string, account: string, secret: string): Promise<void> {
    // Base64: o `find-generic-password -w` devolve em hexadecimal qualquer valor com byte fora do ASCII imprimível
    // (observado em 08/12/2026 com "é"); guardando só ASCII, a leitura volta sempre igual.
    const chunks = splitSecret(Buffer.from(secret, "utf8").toString("base64"));
    const targets = chunks.map((chunk, index) => ({ name: partName(service, index), chunk }));
    // O item principal vai por último: quem lê vê as partes novas antes do cabeçalho novo.
    for (const target of [...targets.slice(1), ...targets.slice(0, 1)]) {
      await this.addViaStdin(target.name, account, target.chunk);
    }
    for (let index = targets.length; index < MAX_PARTS; index += 1) {
      if (!(await this.deleteSingle(partName(service, index), account))) {
        break;
      }
    }
  }

  /**
   * Item do Claude Code (slot): um item só, no formato que ele lê. Cabe na linha do `security -i`: vai pelo stdin.
   * Não cabe: vai em argv, exatamente como o próprio Claude Code faz nesse caso ("the credentials exceed the
   * security -i stdin limit; using argv", visto no binário 2.1.337). O argv fica visível a processos do mesmo
   * usuário enquanto o `security` roda (milissegundos); é a mesma exposição que o Claude Code já tem.
   */
  private async writeSingleItem(service: string, account: string, secret: string): Promise<void> {
    const hex = toHex(secret);
    if (stdinLine(account, service, hex).length <= SECURITY_STDIN_LINE_LIMIT) {
      await this.addViaStdin(service, account, secret);
      return;
    }
    const result = await this.runner.run(SECURITY_BINARY, [
      "add-generic-password",
      "-U",
      "-a",
      account,
      "-s",
      service,
      "-X",
      hex,
    ]);
    if (result.exitCode !== 0) {
      throw new KeychainError(`falha ao gravar item ${service} no cofre (código ${result.exitCode})`);
    }
  }

  private async addViaStdin(service: string, account: string, chunk: string): Promise<void> {
    const line = stdinLine(account, service, toHex(chunk));
    if (line.length > SECURITY_STDIN_LINE_LIMIT) {
      throw new KeychainError(`pedaço grande demais para o security -i no item ${service}`);
    }
    const result = await this.runner.run(SECURITY_BINARY, ["-i"], { input: line });
    if (result.exitCode !== 0) {
      throw new KeychainError(`falha ao gravar item ${service} no cofre (código ${result.exitCode})`);
    }
  }

  private async refuseClaudeOverflow(service: string, account: string): Promise<void> {
    if (await this.exists(service + CLAUDE_OVERFLOW_SUFFIX, account)) {
      throw new KeychainError(
        `o item ${service} usa o transbordo do Claude Code, que o cca não sabe ler nem gravar; nada foi alterado`,
      );
    }
  }

  async exists(service: string, account: string): Promise<boolean> {
    assertSafeName("serviço", service);
    assertSafeName("conta", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode === 0) {
      return true;
    }
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return false;
    }
    throw new KeychainError(`falha ao consultar item ${service} no cofre (código ${result.exitCode})`);
  }

  /** Data de modificação do item, lida dos atributos (sem `-w`, sem `-g`: o segredo não é pedido). */
  async modifiedAt(service: string, account: string): Promise<Date | undefined> {
    assertSafeName("serviço", service);
    assertSafeName("conta", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode !== 0) {
      return undefined;
    }
    return parseModificationDate(result.stdout);
  }

  private async readSingle(service: string, account: string): Promise<string | undefined> {
    assertSafeName("serviço", service);
    assertSafeName("conta", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "find-generic-password",
      "-a",
      account,
      "-s",
      service,
      "-w",
    ]);
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return undefined;
    }
    if (result.exitCode !== 0) {
      throw new KeychainError(`falha ao ler item ${service} do cofre (código ${result.exitCode})`);
    }
    return result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
  }

  /** true = apagou; false = não existia. */
  private async deleteSingle(service: string, account: string): Promise<boolean> {
    assertSafeName("serviço", service);
    assertSafeName("conta", account);
    const result = await this.runner.run(SECURITY_BINARY, [
      "delete-generic-password",
      "-a",
      account,
      "-s",
      service,
    ]);
    if (result.exitCode === EXIT_ITEM_NOT_FOUND) {
      return false;
    }
    if (result.exitCode !== 0) {
      throw new KeychainError(`falha ao remover item ${service} do cofre (código ${result.exitCode})`);
    }
    return true;
  }
}

/** Lê `"mdat"<timedate>=0x... "YYYYMMDDHHMMSSZ\000"` da saída de atributos. Formato não conferido no Keychain real. */
export function parseModificationDate(attributes: string): Date | undefined {
  const start = attributes.indexOf(MODIFICATION_ATTRIBUTE);
  if (start < 0) {
    return undefined;
  }
  const lineEnd = attributes.indexOf("\n", start);
  const line = attributes.slice(start, lineEnd < 0 ? undefined : lineEnd);
  const quoteStart = line.indexOf('"', MODIFICATION_ATTRIBUTE.length);
  if (quoteStart < 0) {
    return undefined;
  }
  const stamp = line.slice(quoteStart + 1, quoteStart + 15);
  const zone = line.charAt(quoteStart + 15);
  if (stamp.length !== 14 || zone !== "Z" || !isAllDigits(stamp)) {
    return undefined;
  }
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:${stamp.slice(12, 14)}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function isAllDigits(text: string): boolean {
  for (const character of text) {
    if (character < "0" || character > "9") {
      return false;
    }
  }
  return true;
}
