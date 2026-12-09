import { type Notifier, NotifyChannel, type NotifyCommandRunner } from "./notifier.js";

/** Runs the argv of `notify.command` (no shell) with the text on stdin. */
export class CommandNotifier implements Notifier {
  constructor(
    private readonly runner: NotifyCommandRunner,
    private readonly argv: readonly string[],
  ) {}

  async send(text: string): Promise<NotifyChannel> {
    const [command, ...args] = this.argv;
    if (command === undefined) throw new Error("empty notification command");
    await this.runner.run(command, args, text);
    return NotifyChannel.Command;
  }
}
