// Shared support for the desktop notification tests: a fake command runner and channel dependencies per platform.
import type { OsChannelDeps } from "../src/notify/os-channel.js";
import type { OsCommandResult, OsCommandRunner } from "../src/notify/os-command.js";
import type { OsPlatform } from "../src/notify/os-platform.js";

export interface OsCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly input: string | undefined;
  readonly timeoutMs: number;
}

/** Scripted runner: answers per command name; nothing really runs. */
export class FakeOsRunner implements OsCommandRunner {
  readonly calls: OsCall[] = [];
  results = new Map<string, OsCommandResult>();
  fallback: OsCommandResult = { stdout: "", exitCode: 0, timedOut: false };

  answer(program: string, result: Partial<OsCommandResult>): void {
    this.results.set(program, { stdout: "", exitCode: 0, timedOut: false, ...result });
  }

  async run(
    command: string,
    args: readonly string[],
    options: { input?: string; timeoutMs: number },
  ): Promise<OsCommandResult> {
    this.calls.push({ command, args, input: options.input, timeoutMs: options.timeoutMs });
    return this.results.get(command) ?? this.fallback;
  }
}

export function osDeps(
  platform: OsPlatform,
  programs: readonly string[],
  env: Record<string, string> = {},
  runner: FakeOsRunner = new FakeOsRunner(),
): { deps: OsChannelDeps; runner: FakeOsRunner } {
  const found = new Map(programs.map((name) => [name, `/fake/bin/${name}`]));
  return {
    runner,
    deps: {
      platform,
      runner,
      env,
      resolveExecutable: async (name) => found.get(name) ?? null,
    },
  };
}

export const GUI_ENV = { DISPLAY: ":0" } as const;
