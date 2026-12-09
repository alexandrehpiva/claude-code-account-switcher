import type { CommandRunner } from "./command-runner.js";

/** Envia o aviso ao dono. Falha lança; quem chama decide que isso nunca desfaz a troca. */
export interface Notifier {
  send(text: string): Promise<void>;
}

/** Roda o argv de `notify.command` (sem shell) com o texto no stdin. */
export class CommandNotifier implements Notifier {
  constructor(
    private readonly runner: CommandRunner,
    private readonly argv: readonly string[],
  ) {}

  async send(text: string): Promise<void> {
    const [command, ...args] = this.argv;
    if (command === undefined) throw new Error("comando de aviso vazio");
    await this.runner.run(command, args, text);
  }
}
