import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CcaPaths } from "../core/paths.js";
import { SourceKind, VaultState } from "./constants.js";

const accountStateSchema = z.object({
  state: z.enum([VaultState.Parked, VaultState.Active]),
  accountHash: z.string(),
  /** true = a cópia do cofre é só backup (a viva está no slot) ou pode estar velha. */
  vaultObsolete: z.boolean(),
  label: z.string().nullable(),
  source: z.enum([SourceKind.Slot, SourceKind.Folder, SourceKind.Login]),
  /** Pasta de origem do import, quando houver (aviso de dono duplicado). Caminho, nunca segredo. */
  sourceFolder: z.string().nullable(),
  updatedAt: z.string(),
});
export type AccountVaultState = z.infer<typeof accountStateSchema>;

const swapStateSchema = z.object({
  version: z.literal(1),
  activeAccountId: z.string().nullable(),
  accounts: z.record(z.string(), accountStateSchema),
  lastSwap: z.object({ journalId: z.string(), finishedAt: z.string() }).nullable(),
});
export type SwapState = z.infer<typeof swapStateSchema>;

export function emptyState(): SwapState {
  return { version: 1, activeAccountId: null, accounts: {}, lastSwap: null };
}

export function swapStatePath(paths: CcaPaths): string {
  return join(paths.home, "swap-state.json");
}

/** Estado da troca (sem segredo): quem está ativo, quem está guardado, se a cópia do cofre é só backup. */
export class SwapStateStore {
  constructor(private readonly file: string) {}

  async load(): Promise<SwapState> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") {
        return emptyState();
      }
      throw error;
    }
    return swapStateSchema.parse(JSON.parse(text));
  }

  async save(state: SwapState): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, this.file);
  }
}
