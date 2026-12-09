import { randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ClockPort } from "../core/types.js";
import { SwapRefusedError } from "./errors.js";

export type ProcessAliveCheck = (pid: number) => boolean;

export const systemProcessAlive: ProcessAliveCheck = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

interface LockContent {
  readonly pid: number;
  readonly token: string;
  readonly acquiredAt: string;
}

export interface LockHandle {
  /** true quando a trava era de um dono morto ou vencido e foi assumida. */
  readonly tookOverStale: boolean;
  release(): Promise<void>;
}

/**
 * Trava exclusiva do cca (passo 1). É a trava PRÓPRIA do cca: o caminho da trava de renovação do CLI do Claude
 * Code é desconhecido, então não há exclusão mútua com ele. Risco residual registrado em docs/lab/swap/RESULTADOS.md.
 */
export class SwapLock {
  constructor(
    private readonly file: string,
    private readonly clock: ClockPort,
    private readonly staleMs: number,
    private readonly isAlive: ProcessAliveCheck = systemProcessAlive,
  ) {}

  async acquire(): Promise<LockHandle> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const content: LockContent = {
      pid: process.pid,
      token: randomBytes(8).toString("hex"),
      acquiredAt: this.clock.now().toISOString(),
    };
    let tookOverStale = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await writeFile(this.file, JSON.stringify(content), { flag: "wx", mode: 0o600 });
        return { tookOverStale, release: () => this.releaseIf(content.token) };
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") {
          throw error;
        }
      }
      if (!(await this.isStale())) {
        throw new SwapRefusedError("outra troca está em andamento; tente de novo quando ela terminar");
      }
      await rm(this.file, { force: true });
      tookOverStale = true;
    }
    throw new SwapRefusedError("não consegui obter a trava da troca; tente de novo");
  }

  private async isStale(): Promise<boolean> {
    let existing: LockContent;
    try {
      existing = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
    } catch {
      return true; // trava ilegível ou sumida no meio: não é de ninguém vivo
    }
    const ageMs = this.clock.now().getTime() - new Date(existing.acquiredAt).getTime();
    return !this.isAlive(existing.pid) || ageMs > this.staleMs;
  }

  private async releaseIf(token: string): Promise<void> {
    try {
      const current = JSON.parse(await readFile(this.file, "utf8")) as LockContent;
      if (current.token !== token) {
        return; // outra troca já assumiu a trava vencida; não removo a dela
      }
    } catch {
      return;
    }
    await rm(this.file, { force: true });
  }
}
