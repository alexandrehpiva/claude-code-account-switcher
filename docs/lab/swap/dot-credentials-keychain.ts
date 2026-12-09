import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { KeychainWithModificationTime } from "../../../src/keychain/port.js";

const FILE_NAME = ".credentials.json";

/**
 * LAB-ONLY adapter: the fictional slot lives in `<folder>/.credentials.json` (Claude Code's file-based fallback),
 * which is where the real `claude`, without a Keychain, looks for the credential. The remaining items (own vault
 * and backups) go to the given lab file vault.
 */
export class DotCredentialsKeychain implements KeychainWithModificationTime {
  constructor(
    private readonly configDir: string,
    private readonly slotService: string,
    private readonly others: KeychainWithModificationTime,
  ) {}

  private file(): string {
    return join(this.configDir, FILE_NAME);
  }

  async read(service: string, account: string): Promise<string | undefined> {
    if (service !== this.slotService) {
      return this.others.read(service, account);
    }
    try {
      return await readFile(this.file(), "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return undefined;
      }
      throw error;
    }
  }

  async write(service: string, account: string, secret: string): Promise<void> {
    if (service !== this.slotService) {
      return this.others.write(service, account, secret);
    }
    await mkdir(this.configDir, { recursive: true });
    const temporary = `${this.file()}.cca.tmp`;
    await writeFile(temporary, secret, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, this.file());
  }

  async delete(service: string, account: string): Promise<void> {
    if (service !== this.slotService) {
      return this.others.delete(service, account);
    }
    await rm(this.file(), { force: true });
  }

  async exists(service: string, account: string): Promise<boolean> {
    return (await this.read(service, account)) !== undefined;
  }

  async modifiedAt(service: string, account: string): Promise<Date | undefined> {
    if (service !== this.slotService) {
      return this.others.modifiedAt(service, account);
    }
    try {
      return (await stat(this.file())).mtime;
    } catch {
      return undefined;
    }
  }
}
