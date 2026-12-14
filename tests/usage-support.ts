import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Command } from "commander";
import { registerUsageCommands } from "../src/cli/usage-commands.js";
import type { AccountRecord } from "../src/core/types.js";
import { hashAccountUuid } from "../src/registry/account-identity.js";
import { RegistryStore } from "../src/registry/store.js";
import { JournalKind, StepStatus, SwapOutcome, SwapStep } from "../src/swap/constants.js";
import { JournalStore } from "../src/swap/journal.js";
import { makeAccount, NOW, PLANTED, type Sandbox } from "./registry-support.js";
import { MutableClock } from "./swap-helpers.js";

/** Fictional conversation content and paths that must never reach an output, a log or the cache. */
export const CONVERSATION_SECRET = "FICTIONAL-PRIVATE-CONVERSATION-TEXT";
export const PRIVATE_PATH = "/fictional/private/client-project";

export const HASH_A = hashAccountUuid(PLANTED.uuidA);
export const HASH_B = hashAccountUuid(PLANTED.uuidB);

export interface ResponseOptions {
  readonly at: string;
  readonly requestId?: string | null;
  readonly messageId?: string | null;
  readonly model?: string;
  readonly sessionId?: string;
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly write5m?: number;
  readonly write1h?: number;
  readonly speed?: string;
  readonly geo?: string;
  readonly webSearch?: number;
  /** Writes only the flat `cache_creation_input_tokens` counter, with no breakdown. */
  readonly flatWrite?: number;
}

/** One assistant record with the fields Claude Code writes, plus conversation content the counter must not keep. */
export function assistantLine(options: ResponseOptions): string {
  const usage: Record<string, unknown> = {
    input_tokens: options.input ?? 10,
    output_tokens: options.output ?? 20,
    cache_read_input_tokens: options.cacheRead ?? 0,
    server_tool_use: { web_search_requests: options.webSearch ?? 0, web_fetch_requests: 0 },
    speed: options.speed ?? "standard",
    inference_geo: options.geo ?? "global",
  };
  if (options.flatWrite === undefined) {
    usage.cache_creation_input_tokens = (options.write5m ?? 0) + (options.write1h ?? 0);
    usage.cache_creation = {
      ephemeral_5m_input_tokens: options.write5m ?? 0,
      ephemeral_1h_input_tokens: options.write1h ?? 0,
    };
  } else {
    usage.cache_creation_input_tokens = options.flatWrite;
  }
  return JSON.stringify({
    type: "assistant",
    timestamp: options.at,
    ...(options.requestId === null ? {} : { requestId: options.requestId ?? "req-1" }),
    sessionId: options.sessionId ?? "session-1",
    cwd: PRIVATE_PATH,
    message: {
      ...(options.messageId === null ? {} : { id: options.messageId ?? "msg-1" }),
      model: options.model ?? "claude-model-a",
      content: [{ type: "text", text: CONVERSATION_SECRET }],
      usage,
    },
  });
}

export function ownerLine(uuid: string, sessionId = "session-1"): string {
  return JSON.stringify({ type: "session-owner", accountUuid: uuid, organizationUuid: "org", sessionId });
}

export function userLine(): string {
  return JSON.stringify({ type: "user", message: { content: `${CONVERSATION_SECRET} usage` } });
}

export async function writeSession(file: string, lines: readonly string[]): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${lines.join("\n")}\n`, "utf8");
}

export async function appendSession(file: string, lines: readonly string[]): Promise<void> {
  await appendFile(file, `${lines.join("\n")}\n`, "utf8");
}

/** `<userHome>/.claude/projects/<project>/<name>.jsonl`: where the default login's sessions live. */
export function defaultSession(sandbox: Sandbox, name: string, project = "project-a"): string {
  return join(sandbox.userHome, ".claude", "projects", project, `${name}.jsonl`);
}

export async function registerAccounts(
  sandbox: Sandbox,
  accounts: ReadonlyArray<Partial<AccountRecord> & Pick<AccountRecord, "id">>,
): Promise<void> {
  await new RegistryStore(sandbox.paths.registryFile).save(accounts.map((account) => makeAccount(account)));
}

/** A committed swap to `to`, finished at `at`. */
export async function journalSwap(sandbox: Sandbox, to: string, at: string): Promise<void> {
  const clock = new MutableClock(new Date(at));
  const store = new JournalStore(sandbox.paths.journalDir, clock);
  const record = await store.create({ kind: JournalKind.Swap, from: null, to, fromHash: null, toHash: null });
  await store.markStep(record, SwapStep.WriteCredential, StepStatus.Done);
  await store.finish(record, SwapOutcome.Committed, null);
}

export interface Run {
  out: string[];
  err: string[];
  exitCode: number;
}

export async function runUsage(
  sandbox: Sandbox,
  argv: readonly string[],
  options: { now?: Date; timeZone?: string } = {},
): Promise<Run> {
  const result: Run = { out: [], err: [], exitCode: 0 };
  const program = new Command("cca").exitOverride();
  registerUsageCommands(program, {
    env: { CCA_HOME: sandbox.home, CCA_USER_HOME: sandbox.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
    setExitCode: (code) => {
      result.exitCode = code;
    },
    clock: new MutableClock(options.now ?? NOW),
    timeZone: options.timeZone ?? "UTC",
  });
  await program.parseAsync(["usage", "tokens", ...argv], { from: "user" });
  return result;
}

export interface JsonBucket {
  day: string;
  accountId: string | null;
  model: string;
  fast: boolean;
  inferenceGeo: string | null;
  attribution: string;
  responses: number;
  inputTokens: number;
  outputTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  cacheReadTokens: number;
  webSearchRequests: number;
}

export interface JsonReport {
  version: number;
  generatedAt: string;
  from: string;
  to: string;
  timeZone: string;
  coveredSince: string | null;
  attribution: Record<string, { responses: number; tokens: number; percent: number }>;
  scan: Record<string, number | boolean>;
  buckets: JsonBucket[];
}

export async function reportOf(
  sandbox: Sandbox,
  argv: readonly string[] = [],
  options: { now?: Date; timeZone?: string } = {},
): Promise<JsonReport> {
  const run = await runUsage(
    sandbox,
    ["--from", "2026-12-01", "--to", "2026-12-07", "--json", ...argv],
    options,
  );
  if (run.exitCode !== 0) throw new Error(run.err.join("\n"));
  return JSON.parse(run.out.join("\n")) as JsonReport;
}
