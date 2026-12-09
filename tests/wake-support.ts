// Shared support for the wake tests: a temporary cca home, seeded stalled sessions, fake notifier and launcher.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach } from "vitest";
import { defaultAutoConfig, type WakeConfig } from "../src/auto/auto-config.js";
import { registerWakeCommands, type WakeCliDeps } from "../src/cli/wake-commands.js";
import { type CcaPaths, resolvePaths } from "../src/core/paths.js";
import type { Notifier } from "../src/notify/notifier.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import type { ResumeRequest, WakeLauncher } from "../src/wake/detached-launcher.js";
import { type StalledSession, StalledSessionStore } from "../src/wake/stalled-sessions.js";
import { MutableClock } from "./swap-helpers.js";

export const WAKE_NOW = new Date("2026-12-09T22:00:00.000Z");
const MINUTE_MS = 60_000;

const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

export class FakeNotifier implements Notifier {
  readonly messages: string[] = [];
  fails = false;
  async send(text: string): Promise<"whatsapp"> {
    if (this.fails) throw new Error("notify failed");
    this.messages.push(text);
    return "whatsapp";
  }
}

export class FakeLauncher implements WakeLauncher {
  readonly requests: ResumeRequest[] = [];
  failFor = new Set<string>();
  async resume(request: ResumeRequest): Promise<void> {
    if (this.failFor.has(request.sessionId)) throw new Error("could not start");
    this.requests.push(request);
  }
}

export async function wakeLab(active: string | null = "maitha-b") {
  const root = await mkdtemp(join(tmpdir(), "cca-wake-"));
  roots.push(root);
  const env = {
    CCA_HOME: join(root, "home"),
    CCA_USER_HOME: join(root, "user"),
    CCA_KEYCHAIN_BACKEND: "file",
  };
  const paths = resolvePaths(env);
  await mkdir(paths.home, { recursive: true });
  const clock = new MutableClock(WAKE_NOW);
  await new SwapStateStore(swapStatePath(paths)).save({
    version: 1,
    activeAccountId: active,
    accounts: {},
    lastSwap: null,
  });
  const store = new StalledSessionStore(paths.stalledSessionsFile, clock);
  return { root, env, paths, clock, store, notifier: new FakeNotifier(), launcher: new FakeLauncher() };
}
export type WakeLab = Awaited<ReturnType<typeof wakeLab>>;

/** Records a stalled session `minutesAgo` minutes before the lab clock. */
export async function stall(
  lab: WakeLab,
  id: string,
  extra: Partial<Omit<StalledSession, "sessionId">> = {},
  minutesAgo = 10,
): Promise<void> {
  await lab.store.record({
    sessionId: id,
    cwd: `/work/${id}`,
    transcriptPath: null,
    pid: 4000,
    accountId: "pessoal",
    at: new Date(lab.clock.now().getTime() - minutesAgo * MINUTE_MS).toISOString(),
    ...extra,
  });
}

export async function setWake(lab: WakeLab, wake: Partial<WakeConfig>): Promise<void> {
  const config = defaultAutoConfig();
  await writeFile(
    lab.paths.autoConfigFile,
    JSON.stringify({ ...config, wake: { ...config.wake, ...wake } }, null, 2),
  );
}

export interface WakeRun {
  out: string[];
  err: string[];
  exitCode: number;
}

export async function runWakeCli(
  lab: WakeLab,
  args: string[],
  deps: Partial<WakeCliDeps> & { alive?: (pid: number) => boolean } = {},
): Promise<WakeRun> {
  const result: WakeRun = { out: [], err: [], exitCode: 0 };
  const { alive, ...rest } = deps;
  const program = new Command("cca").exitOverride();
  registerWakeCommands(program, {
    env: lab.env,
    clock: lab.clock,
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    notifier: lab.notifier,
    launcher: lab.launcher,
    isProcessAlive: alive ?? (() => false),
    resolveExecutable: async () => null,
    writeTerminal: null,
    ...rest,
  });
  await program.parseAsync(["wake", ...args], { from: "user" });
  return result;
}

export async function readWakeEvents(paths: CcaPaths): Promise<Record<string, unknown>[]> {
  const text = await readFile(paths.eventsFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((event) => event.type === "wake.run");
}
