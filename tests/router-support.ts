import { mkdir, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  request,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { CommandRunner } from "../src/auto/command-runner.js";
import type { UsageSample } from "../src/core/types.js";
import type { BlockObservation, CapacityVerdict, ClaudeCapacity } from "../src/router/claude-capacity.js";
import type { Sandbox } from "./registry-support.js";

/** Fake HTTP service on 127.0.0.1 that records what it received (headers and body) and answers with a script. */
export interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: Buffer;
}

export type Responder = (req: IncomingMessage, res: ServerResponse, seen: Seen) => void;

export class FakeHttpService {
  readonly seen: Seen[] = [];
  readonly closedEarly: string[] = [];
  port = 0;
  respond: Responder = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  };
  private server: Server | null = null;

  async listen(): Promise<void> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const seen: Seen = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks),
        };
        this.seen.push(seen);
        res.on("close", () => {
          if (!res.writableFinished) this.closedEarly.push(seen.url);
        });
        this.respond(req, res, seen);
      });
    });
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.port = (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }
}

export interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly rawHeaders: string[];
  readonly body: Buffer;
}

/** Raw client: chooses the Host, the path (absolute included) and the headers without normalizing anything. */
export function send(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: Buffer | string },
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const clientRequest = request(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            rawHeaders: response.rawHeaders,
            body: Buffer.concat(chunks),
          }),
        );
        response.on("error", reject);
      },
    );
    clientRequest.on("error", reject);
    clientRequest.end(options.body);
  });
}

/** Minimal body of a Messages request. */
export function messagesBody(text: string): string {
  return JSON.stringify({
    model: "claude-opus-5-5",
    max_tokens: 16,
    stream: false,
    messages: [{ role: "user", content: text }],
  });
}

export const PLAN_LIMIT_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-reset": "1798588800",
};

export const PLAN_LIMIT_BODY = JSON.stringify({
  type: "error",
  error: { type: "rate_limit_error", message: "usage limit reached" },
});

/** Capacity controlled by the test: active account, verdict and a record of the assessments. */
export class FakeCapacity implements ClaudeCapacity {
  active: string | null = "work-a";
  verdict: CapacityVerdict = {
    decided: true,
    activeBlocked: true,
    noSlack: true,
    activeAccountId: "work-a",
    comebackAt: new Date("2026-12-08T18:00:00.000Z"),
    basis: "wait/no-candidate",
  };
  readonly observations: Array<BlockObservation | null> = [];

  async activeAccountId(): Promise<string | null> {
    return this.active;
  }

  async assess(observation: BlockObservation | null): Promise<CapacityVerdict> {
    this.observations.push(observation);
    return this.verdict;
  }
}

export const SLACK_VERDICT: CapacityVerdict = {
  decided: true,
  activeBlocked: true,
  noSlack: false,
  activeAccountId: "work-a",
  comebackAt: null,
  basis: "swap/exit-blocked",
};

export const FREE_VERDICT: CapacityVerdict = {
  decided: true,
  activeBlocked: false,
  noSlack: false,
  activeAccountId: "work-b",
  comebackAt: null,
  basis: "keep/active-within-limit",
};

/** Writes `usage-cache.json` the way the meter does (no secret). */
export async function seedUsageCache(
  box: Sandbox,
  samples: readonly UsageSample[],
  cachedAt: Date,
): Promise<void> {
  await mkdir(box.home, { recursive: true });
  const entries = Object.fromEntries(
    samples.map((sample) => [sample.accountId, { cachedAt: cachedAt.toISOString(), sample }]),
  );
  await writeFile(join(box.home, "usage-cache.json"), JSON.stringify({ version: 1, entries }));
}

export function sample(
  accountId: string,
  fivePercent: number | null,
  resetsAt: string | null,
  measuredAt: Date,
  blocked = false,
): UsageSample {
  return {
    accountId,
    measuredAt: measuredAt.toISOString(),
    source: "usage-command",
    fiveHourPercent: fivePercent,
    fiveHourResetsAt: resetsAt,
    weeklyPercent: fivePercent === null ? null : 0,
    weeklyResetsAt: null,
    blocked,
  };
}

/** Fake `ps`/`lsof`: no `claude` session open, or one with the given folder. */
export class FakeProcesses implements CommandRunner {
  folder: string | null = null;
  async run(command: string): Promise<string> {
    if (command === "ps")
      return this.folder === null ? "  100 /usr/bin/zsh\n" : "  200 /x/native-binary/claude\n";
    if (command === "lsof") return `p200\nfcwd\nn${this.folder ?? ""}\n`;
    return "";
  }
}
