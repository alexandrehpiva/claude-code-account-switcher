import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RouterLog, RouterStateFile } from "../src/router/router-events.js";
import { RouterServer } from "../src/router/router-server.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";
import {
  FakeCapacity,
  FakeHttpService,
  messagesBody,
  PLAN_LIMIT_BODY,
  PLAN_LIMIT_HEADERS,
  SLACK_VERDICT,
  send,
} from "./router-support.js";

/** FICTIONAL OAuth credential of the client: it must reach Anthropic and NEVER the log or the state file. */
const CLIENT_AUTH = "Bearer sk-ant-oat01-FICTIONAL-client";
const SECRETS = [CLIENT_AUTH, "sk-ant-oat01-FICTIONAL-client"];
const MESSAGES = "/v1/messages?beta=true";
/** A non-loopback IPv4 address of this machine, when it has one (the router must not answer on it). */
const LAN_ADDRESS = Object.values(networkInterfaces())
  .flat()
  .find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;

let box: Sandbox;
let anthropic: FakeHttpService;
let capacity: FakeCapacity;
let clock: FakeClock;
let router: RouterServer;
let port: number;

beforeEach(async () => {
  box = await makeSandbox();
  anthropic = new FakeHttpService();
  await anthropic.listen();
  capacity = new FakeCapacity();
  clock = new FakeClock(NOW);
  anthropic.respond = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "x-origin": "anthropic" });
    res.end(JSON.stringify({ from: "anthropic" }));
  };
  router = new RouterServer({
    port: 0,
    clock,
    anthropicBaseUrl: `http://127.0.0.1:${anthropic.port}`,
    capacity,
    log: new RouterLog(box.paths.routerLogFile),
    state: new RouterStateFile(box.paths.routerStateFile),
  });
  port = await router.start();
});

afterEach(async () => {
  await router.stop();
  await anthropic.close();
  await box.cleanup();
});

const headersOf = (extra: Record<string, string> = {}) => ({
  host: `127.0.0.1:${port}`,
  authorization: CLIENT_AUTH,
  "anthropic-beta": "claude-code-20250219,oauth-2025-04-20",
  "anthropic-version": "2023-06-01",
  "content-type": "application/json",
  ...extra,
});

const post = (path: string, text = "hi", extra: Record<string, string> = {}) =>
  send(port, { method: "POST", path, headers: headersOf(extra), body: messagesBody(text) });

function planLimit(): void {
  anthropic.respond = (_req, res) => {
    res.writeHead(429, PLAN_LIMIT_HEADERS);
    res.end(PLAN_LIMIT_BODY);
  };
}

/** Waits until the router has written `count` decision lines (the decision is recorded after the response is piped). */
async function logLines(count = 1): Promise<Array<Record<string, unknown>>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const text = await readFile(box.paths.routerLogFile, "utf8").catch(() => "");
    const lines = text
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    if (lines.length >= count) return lines;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the router log never reached ${count} lines`);
}

describe("router: plain passthrough to Anthropic (the common path)", () => {
  it("given a Messages POST, when it goes through the router, then Anthropic receives the client's body and headers intact (credential included) and the answer comes back unchanged", async () => {
    // Given / When
    const reply = await post(MESSAGES, "message of turn 1");
    // Then
    expect(reply.status).toBe(200);
    expect(reply.headers["x-origin"]).toBe("anthropic");
    const seen = anthropic.seen[0];
    expect(seen?.url).toBe(MESSAGES);
    expect(seen?.headers.authorization).toBe(CLIENT_AUTH);
    expect(seen?.headers["anthropic-beta"]).toBe("claude-code-20250219,oauth-2025-04-20");
    expect(seen?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen?.headers.host).toBe(`127.0.0.1:${anthropic.port}`);
    expect(seen?.body.toString()).toBe(messagesBody("message of turn 1"));
    expect(capacity.observations).toHaveLength(0);
    expect((await logLines())[0]).toMatchObject({ route: "anthropic", reason: "default", status: 200 });
  });

  it("given a large body (3 MB), when it passes, then it arrives whole and byte for byte equal", async () => {
    // Given
    const big = JSON.stringify({ model: "m", messages: [{ role: "user", content: "x".repeat(3_000_000) }] });
    // When
    const reply = await send(port, { method: "POST", path: MESSAGES, headers: headersOf(), body: big });
    // Then
    expect(reply.status).toBe(200);
    expect(anthropic.seen[0]?.body.equals(Buffer.from(big))).toBe(true);
  });

  it("given paths that are not Messages (GET /v1/models, HEAD /api/hello, POST /v1/other), when they pass, then they go only to Anthropic, streaming, and no decision is recorded", async () => {
    // Given / When
    const models = await send(port, { path: "/v1/models", headers: headersOf() });
    const hello = await send(port, { method: "HEAD", path: "/api/hello", headers: headersOf() });
    const other = await send(port, { method: "POST", path: "/v1/other", headers: headersOf(), body: "{}" });
    // Then
    expect([models.status, hello.status, other.status]).toEqual([200, 200, 200]);
    expect(anthropic.seen.map((seen) => `${seen.method} ${seen.url}`)).toEqual([
      "GET /v1/models",
      "HEAD /api/hello",
      "POST /v1/other",
    ]);
    expect(capacity.observations).toHaveLength(0);
    await expect(readFile(box.paths.routerLogFile, "utf8")).rejects.toThrow();
  });

  it("given an SSE response, when Anthropic has not finished yet, then the first chunk already reached the client (no buffering)", async () => {
    // Given
    let finishUpstream: () => void = () => undefined;
    anthropic.respond = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
      finishUpstream = () => res.end("event: message_stop\ndata: {}\n\n");
    };
    // When
    const firstChunk = await new Promise<string>((resolve, reject) => {
      const clientRequest = request(
        { host: "127.0.0.1", port, method: "POST", path: MESSAGES, headers: headersOf() },
        (response) => {
          response.once("data", (chunk: Buffer) => {
            resolve(chunk.toString());
            finishUpstream();
            response.resume();
          });
        },
      );
      clientRequest.on("error", reject);
      clientRequest.end(messagesBody("stream"));
    });
    // Then
    expect(firstChunk).toContain("message_start");
  });

  it("given a compressed (gzip) response, when it passes, then the bytes and the content-encoding arrive undecoded", async () => {
    // Given
    const compressed = gzipSync(Buffer.from(JSON.stringify({ from: "anthropic", data: "y".repeat(500) })));
    anthropic.respond = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
      res.end(compressed);
    };
    // When
    const reply = await post(MESSAGES, "hi", { "accept-encoding": "gzip" });
    // Then
    expect(reply.headers["content-encoding"]).toBe("gzip");
    expect(reply.body.equals(compressed)).toBe(true);
  });

  it("given a compressed request body, when it passes, then Anthropic receives the same bytes and the content-encoding", async () => {
    // Given
    const compressed = gzipSync(Buffer.from(messagesBody("compressed")));
    // When
    await send(port, {
      method: "POST",
      path: MESSAGES,
      headers: headersOf({ "content-encoding": "gzip" }),
      body: compressed,
    });
    // Then
    expect(anthropic.seen[0]?.body.equals(compressed)).toBe(true);
    expect(anthropic.seen[0]?.headers["content-encoding"]).toBe("gzip");
  });

  it("given that the client gives up in the middle of the response, when the connection closes, then the request to Anthropic is cancelled", async () => {
    // Given
    anthropic.respond = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message_start\ndata: {}\n\n");
    };
    // When
    await new Promise<void>((resolve) => {
      const clientRequest = request(
        { host: "127.0.0.1", port, method: "POST", path: MESSAGES, headers: headersOf() },
        (response) => {
          response.once("data", () => {
            clientRequest.destroy();
            resolve();
          });
        },
      );
      clientRequest.on("error", () => undefined);
      clientRequest.end(messagesBody("cancel"));
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    // Then
    expect(anthropic.closedEarly).toEqual([MESSAGES]);
  });

  it("given that Anthropic is unreachable, when a request arrives, then the client gets a clear JSON error in Anthropic's format and the decision is recorded", async () => {
    // Given
    await anthropic.close();
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body.toString())).toMatchObject({
      type: "error",
      error: { type: "api_error", message: "The cca router could not reach Anthropic." },
    });
    expect((await logLines())[0]).toMatchObject({ reason: "upstream-error", status: 502 });
  });

  it("given that Anthropic is unreachable, when a path that is not Messages arrives, then the same clear error is returned", async () => {
    // Given
    await anthropic.close();
    // When
    const reply = await send(port, { path: "/v1/models", headers: headersOf() });
    // Then
    expect(reply.status).toBe(502);
    expect(JSON.parse(reply.body.toString())).toMatchObject({ error: { type: "api_error" } });
  });
});

describe("router: every response reaches the client untouched, and the decision is recorded", () => {
  it("given a burst 429 (no plan headers), when it arrives, then it is passed through intact and nothing is assessed", async () => {
    // Given
    anthropic.respond = (_req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "2" });
      res.end('{"type":"error"}');
    };
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(reply.headers["retry-after"]).toBe("2");
    expect(reply.body.toString()).toBe('{"type":"error"}');
    expect(capacity.observations).toHaveLength(0);
    expect((await logLines())[0]).toMatchObject({ reason: "rate-limit-not-plan", status: 429 });
  });

  it("given a 5xx from Anthropic, when it arrives, then it is passed through and recorded as the default path", async () => {
    // Given
    anthropic.respond = (_req, res) => {
      res.writeHead(529, { "content-type": "application/json" });
      res.end('{"type":"error","error":{"type":"overloaded_error"}}');
    };
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(529);
    expect((await logLines())[0]).toMatchObject({ reason: "default", status: 529 });
  });

  it("given a plan limit and no Claude account with headroom, when it arrives, then the 429 is passed through INTACT (headers and body) and recorded with the no-slack reason", async () => {
    // Given
    planLimit();
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(reply.headers["anthropic-ratelimit-unified-representative-claim"]).toBe("five_hour");
    expect(reply.headers["anthropic-ratelimit-unified-status"]).toBe("rejected");
    expect(reply.body.toString()).toBe(PLAN_LIMIT_BODY);
    expect((await logLines())[0]).toMatchObject({
      route: "anthropic",
      reason: "plan-limit-no-slack-passthrough",
      path: "/v1/messages",
      status: 429,
    });
    expect(capacity.observations[0]?.accountId).toBe("work-a");
  });

  it("given a plan limit but another Claude account with headroom, when it arrives, then the 429 is passed through INTACT and recorded as slack available", async () => {
    // Given
    planLimit();
    capacity.verdict = SLACK_VERDICT;
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(reply.body.toString()).toBe(PLAN_LIMIT_BODY);
    expect((await logLines())[0]).toMatchObject({ route: "anthropic", reason: "plan-limit-slack-available" });
  });

  it("given a plan limit and cca unable to decide (no active account in the vault), when it arrives, then the 429 is passed through", async () => {
    // Given
    planLimit();
    capacity.active = null;
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect((await logLines())[0]).toMatchObject({ reason: "plan-limit-undecidable" });
  });

  it("given a plan limit and a verdict that is not decided, when it arrives, then the 429 is passed through as undecidable", async () => {
    // Given
    planLimit();
    capacity.verdict = { ...SLACK_VERDICT, decided: false };
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect((await logLines())[0]).toMatchObject({ reason: "plan-limit-undecidable" });
  });

  it("given a plan limit and an assessment that throws, when it arrives, then the 429 still reaches the client and the decision is undecidable", async () => {
    // Given
    planLimit();
    capacity.assess = async () => {
      throw new Error("boom");
    };
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(reply.body.toString()).toBe(PLAN_LIMIT_BODY);
    expect((await logLines())[0]).toMatchObject({ reason: "plan-limit-undecidable" });
  });

  it("given a plan limit on count_tokens, when it arrives, then it is assessed like a Messages request", async () => {
    // Given
    planLimit();
    // When
    const reply = await post("/v1/messages/count_tokens");
    // Then
    expect(reply.status).toBe(429);
    expect((await logLines())[0]).toMatchObject({ path: "/v1/messages/count_tokens" });
  });

  it("given a plan limit on a path that is not watched, when it arrives, then it is passed through and nothing is assessed", async () => {
    // Given
    planLimit();
    // When
    const reply = await send(port, { path: "/v1/models", headers: headersOf() });
    // Then
    expect(reply.status).toBe(429);
    expect(capacity.observations).toHaveLength(0);
  });
});

describe("router: the 429 belongs to the account that sent the request, not to the one active on arrival", () => {
  /** Like the real `ClaudeCapacityJudge`: the observation only marks the ACTIVE account as blocked if it is the same account. */
  function overlayLikeJudge(): void {
    capacity.assess = async (observation) => {
      capacity.observations.push(observation);
      const blocked = observation !== null && observation.accountId === capacity.active;
      return {
        decided: true,
        activeBlocked: blocked,
        noSlack: blocked,
        activeAccountId: capacity.active,
        comebackAt: null,
        basis: blocked ? "wait/no-candidate" : "keep/active-within-limit",
      };
    };
  }

  it("given that the request left with account A, the slot swapped to B (with headroom) and the 429 arrived later, when the router decides, then the limit is A's only, the 429 is passed through and the reason is slack available", async () => {
    // Given
    overlayLikeJudge();
    anthropic.respond = (_req, res) => {
      capacity.active = "work-b";
      res.writeHead(429, PLAN_LIMIT_HEADERS);
      res.end(PLAN_LIMIT_BODY);
    };
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(reply.body.toString()).toBe(PLAN_LIMIT_BODY);
    expect(capacity.observations[0]?.accountId).toBe("work-a");
    expect((await logLines())[0]).toMatchObject({ reason: "plan-limit-slack-available" });
  });

  it("given that the 429 arrives and the active account is still the one that sent, when there is no headroom, then the 429 is passed through and recorded as no slack", async () => {
    // Given
    overlayLikeJudge();
    planLimit();
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(capacity.observations[0]?.accountId).toBe("work-a");
    expect((await logLines())[0]).toMatchObject({ reason: "plan-limit-no-slack-passthrough" });
  });

  it("given that the active account could not be read when the request left, when a plan limit arrives, then it is read again for the attribution", async () => {
    // Given
    let calls = 0;
    capacity.activeAccountId = async () => {
      calls += 1;
      if (calls === 1) throw new Error("unreadable");
      return "work-a";
    };
    planLimit();
    // When
    const reply = await post(MESSAGES);
    // Then
    expect(reply.status).toBe(429);
    expect(capacity.observations[0]?.accountId).toBe("work-a");
  });
});

describe("router: security and logging", () => {
  it("given an Origin header, a wrong Host or an absolute path, when it arrives, then it is refused without talking to anyone", async () => {
    // Given / When
    const withOrigin = await post(MESSAGES, "hi", { origin: "https://evil.example" });
    const wrongHost = await send(port, { path: "/v1/models", headers: { host: "evil.example" } });
    const absolute = await send(port, {
      path: "http://evil.example/v1/models",
      headers: { host: `127.0.0.1:${port}` },
    });
    // Then
    expect(withOrigin.status).toBe(403);
    expect(wrongHost.status).toBe(403);
    expect(absolute.status).toBe(400);
    expect(anthropic.seen).toHaveLength(0);
  });

  it("given Host localhost:port, when it arrives, then it is accepted", async () => {
    const reply = await send(port, { path: "/v1/models", headers: { host: `localhost:${port}` } });
    expect(reply.status).toBe(200);
  });

  it("given the health path, when queried, then it answers without going to Anthropic", async () => {
    // Given / When
    const reply = await send(port, { path: "/_cca/health", headers: { host: `127.0.0.1:${port}` } });
    // Then
    expect(JSON.parse(reply.body.toString())).toEqual({ ok: true, service: "cca-router" });
    expect(anthropic.seen).toHaveLength(0);
  });

  it.skipIf(LAN_ADDRESS === undefined)(
    "given the router listens, when a connection comes through a non-loopback address of this machine, then it is refused",
    async () => {
      // Given / When
      const { createConnection } = await import("node:net");
      const code = await new Promise<string | undefined>((resolve) => {
        const socket = createConnection({ host: LAN_ADDRESS as string, port }, () => {
          socket.destroy();
          resolve(undefined);
        });
        socket.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
      });
      // Then
      expect(code).toBe("ECONNREFUSED");
    },
  );

  it("given several decisions, when the router.log and the state are read, then there is only time, route, reason and path: no token, header or body", async () => {
    // Given
    await post(MESSAGES, "secret-in-the-body");
    planLimit();
    await post(MESSAGES, "secret-in-the-body");
    await logLines(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // When
    const log = await readFile(box.paths.routerLogFile, "utf8");
    const state = await readFile(box.paths.routerStateFile, "utf8");
    // Then
    for (const secret of [...SECRETS, "secret-in-the-body", "oauth-2025"]) {
      expect(log).not.toContain(secret);
      expect(state).not.toContain(secret);
    }
    const events = log
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const event of events) {
      expect(
        Object.keys(event).every((key) => ["at", "route", "reason", "path", "status"].includes(key)),
      ).toBe(true);
    }
    // Each line is appended on its own, in the background, and carries its time: the line order is not promised.
    expect(events.map((event) => event.reason).sort()).toEqual([
      "default",
      "plan-limit-no-slack-passthrough",
    ]);
    const persisted = JSON.parse(state) as { lastDecision: { reason: string }; port: number };
    expect(persisted.lastDecision.reason).toBe("plan-limit-no-slack-passthrough");
    expect(persisted.port).toBe(port);
    expect(join(box.home, "router-state.json")).toBe(box.paths.routerStateFile);
  });
});
