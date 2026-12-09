import { join } from "node:path";
import type { AccountRecord, ClockPort, UsageSample } from "../core/types.js";
import { parseUsageOutput, usageLinesToSample } from "./usage-parser.js";
import { type ProcessRunner, type UsageSource, UsageSourceError } from "./usage-source.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const ENV_BINARY = "/usr/bin/env";

export interface UsageCommandSourceOptions {
  readonly runner: ProcessRunner;
  readonly clock: ClockPort;
  /** Binário do Claude Code (nome no PATH ou caminho absoluto). */
  readonly claudeCommand: string;
  /** Pasta base das pastas neutras onde o `claude -p /usage` roda (uma por conta, fora de qualquer projeto). */
  readonly probeDir: string;
  readonly timeoutMs?: number;
  readonly defaultTimeZone?: string;
}

/**
 * Mede o uso rodando `claude -p /usage` com `CLAUDE_CONFIG_DIR` da conta, como o assistente faz
 * (the assistant, `src/agent/usage-probe.ts`). Não usa o modelo. A variável vai por `/usr/bin/env`, para o `cca`
 * não precisar ler nem copiar `process.env`; a conta de slot padrão não define a variável.
 */
export class UsageCommandSource implements UsageSource {
  readonly kind: UsageSample["source"] = "usage-command";
  readonly spawnsProcess = true;

  constructor(private readonly options: UsageCommandSourceOptions) {}

  async read(account: AccountRecord): Promise<UsageSample | null> {
    const environment = account.configDir === null ? [] : [`CLAUDE_CONFIG_DIR=${account.configDir}`];
    const output = await this.options.runner.run({
      command: ENV_BINARY,
      args: [...environment, this.options.claudeCommand, "-p", "/usage"],
      cwd: join(this.options.probeDir, account.id),
      timeoutMs: this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    });
    const sample = usageLinesToSample(parseUsageOutput(output), {
      accountId: account.id,
      now: this.options.clock.now(),
      source: this.kind,
      ...(this.options.defaultTimeZone ? { defaultTimeZone: this.options.defaultTimeZone } : {}),
    });
    if (sample === null) throw new UsageSourceError("o /usage respondeu num formato que não reconheço");
    return sample;
  }
}
