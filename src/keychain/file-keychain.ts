import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { KeychainWithModificationTime } from "./port.js";

const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

/**
 * Backend de laboratório: um arquivo 0600 por item em `CCA_LAB_KEYCHAIN_DIR`. Só para contas fictícias.
 * O nome do arquivo é um hash de (serviço, conta); o conteúdo é o segredo fictício em texto.
 */
export class FileKeychain implements KeychainWithModificationTime {
  private counter = 0;

  constructor(private readonly directory: string) {}

  async read(service: string, account: string): Promise<string | undefined> {
    try {
      return await readFile(this.fileFor(service, account), "utf8");
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async write(service: string, account: string, secret: string): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: DIRECTORY_MODE });
    const target = this.fileFor(service, account);
    this.counter += 1;
    const temporary = `${target}.${process.pid}.${this.counter}.tmp`;
    await writeFile(temporary, secret, { mode: FILE_MODE });
    await chmod(temporary, FILE_MODE);
    await rename(temporary, target);
  }

  async delete(service: string, account: string): Promise<void> {
    await rm(this.fileFor(service, account), { force: true });
  }

  async exists(service: string, account: string): Promise<boolean> {
    try {
      await stat(this.fileFor(service, account));
      return true;
    } catch (error) {
      if (isMissing(error)) {
        return false;
      }
      throw error;
    }
  }

  async modifiedAt(service: string, account: string): Promise<Date | undefined> {
    try {
      return (await stat(this.fileFor(service, account))).mtime;
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private fileFor(service: string, account: string): string {
    const digest = createHash("sha256").update(`${service}\u0000${account}`).digest("hex");
    return join(this.directory, `${digest.slice(0, 32)}.item`);
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT";
}
