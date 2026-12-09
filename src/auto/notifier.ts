import type { CommandRunner } from "./command-runner.js";

/** Sends the notification. A failure throws; the caller decides that this never undoes the swap. */
export interface Notifier {
  send(text: string): Promise<void>;
}

/** Runs the argv of `notify.command` (no shell) with the text on stdin. */
export class CommandNotifier implements Notifier {
  constructor(
    private readonly runner: CommandRunner,
    private readonly argv: readonly string[],
  ) {}

  async send(text: string): Promise<void> {
    const [command, ...args] = this.argv;
    if (command === undefined) throw new Error("empty notification command");
    await this.runner.run(command, args, text);
  }
}
