import { createHash } from "node:crypto";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { KeychainWithModificationTime } from "./port.js";
import { ensurePrivateDirectory, writePrivateFileAtomic } from "./private-files.js";

/**
 * Lab (sandbox) backend: one 0600 file per item in `CCA_LAB_KEYCHAIN_DIR`. For fake accounts only. Also the vault of the Linux backend.
 * The file name is a hash of (service, account); the content is the fake secret in plain text.
 */
export class FileKeychain implements KeychainWithModificationTime {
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
    await ensurePrivateDirectory(this.directory);
    await writePrivateFileAtomic(this.fileFor(service, account), secret);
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
