import type { AccountId, AccountRecord, Choice } from "../core/types.js";
import type { LaunchUrgency } from "./constants.js";

/** Escolha automática de conta (onda 1: `choose(folder, urgency)`). Injetada; o launcher não conhece a implementação. */
export interface AccountChooser {
  choose(folder: string, urgency: LaunchUrgency): Promise<Choice>;
}

/** Leitura de uma conta do registro por id. Injetada. */
export interface AccountDirectory {
  get(id: AccountId): Promise<AccountRecord | undefined>;
}

export interface ProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  /** Ambiente completo do processo filho (já sem as variáveis de conta herdadas). */
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** Executa um processo com stdio herdado e devolve o código de saída. Injetável para teste. */
export interface ProcessRunner {
  run(request: ProcessRequest): Promise<number>;
}

/** Pergunta de confirmação ao dono (sim/não). Injetável para teste. */
export type ConfirmPrompt = (message: string) => Promise<boolean>;
