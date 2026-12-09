import type { AccountRecord, UsageSample } from "../core/types.js";

/**
 * Fonte de uso de uma conta. `read` devolve null quando a fonte não tem nada daquela conta (não é erro);
 * lança `UsageSourceError` quando tentou e falhou. O medidor transforma ambos em "não medido", sem derrubar o status.
 */
export interface UsageSource {
  readonly kind: UsageSample["source"];
  /** true = a fonte executa um processo (`claude`); só roda com `status --live`. */
  readonly spawnsProcess: boolean;
  read(account: AccountRecord): Promise<UsageSample | null>;
}

/** Falha de fonte com texto seguro para mostrar (nunca repassa saída ou mensagem de processo). */
export class UsageSourceError extends Error {}

/** Porta de processo injetável. A implementação real fica em `process-runner.ts`; no teste, um fake. */
export interface ProcessRunner {
  run(request: ProcessRequest): Promise<string>;
}

export interface ProcessRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}
