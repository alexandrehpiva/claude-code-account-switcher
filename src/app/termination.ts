/**
 * What `cca` does when it is told to stop (SIGTERM, SIGINT, SIGHUP) in the middle of a command that has a child
 * process and temporary folders, such as `cca account add`: the work is told to stop (an abort signal), it stops the
 * child and deletes the folders through its own `finally` blocks, and only then does the process end, with the exit
 * code a shell reports for that signal (128 + the number). If the work does not finish in `graceMs` (it is waiting for
 * the owner's answer, say), the process ends anyway.
 */
export const TERMINATION_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
const SIGNAL_NUMBER: Readonly<Record<string, number>> = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };
const SIGNAL_EXIT_BASE = 128;
export const DEFAULT_TERMINATION_GRACE_MS = 8000;

export interface SignalSource {
  on(signal: string, listener: () => void): unknown;
  off(signal: string, listener: () => void): unknown;
}

export interface TerminationOptions {
  /** Where the signals come from. Default: the process. */
  readonly source?: SignalSource;
  /** Ends the process. Default: `process.exit`. Tests inject a recorder. */
  readonly exit?: (code: number) => void;
  readonly graceMs?: number;
}

export async function withTermination<T>(
  options: TerminationOptions,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const source: SignalSource = options.source ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const graceMs = options.graceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  const controller = new AbortController();
  let received: string | null = null;
  let timer: NodeJS.Timeout | null = null;
  const codeOf = (signal: string): number => SIGNAL_EXIT_BASE + (SIGNAL_NUMBER[signal] ?? 0);
  const listeners = TERMINATION_SIGNALS.map((signal) => {
    const listener = (): void => {
      if (received !== null) return;
      received = signal;
      controller.abort();
      timer = setTimeout(() => exit(codeOf(signal)), graceMs);
    };
    source.on(signal, listener);
    return { signal, listener };
  });
  try {
    return await work(controller.signal);
  } finally {
    for (const { signal, listener } of listeners) source.off(signal, listener);
    if (timer !== null) clearTimeout(timer);
    if (received !== null) exit(codeOf(received));
  }
}
