import {
  createServer,
  Agent as HttpAgent,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { PassThrough, Readable } from "node:stream";
import type { AccountId, ClockPort } from "../core/types.js";
import type { BlockObservation, ClaudeCapacity } from "./claude-capacity.js";
import {
  ROUTER_HEALTH_PATH,
  ROUTER_HOST,
  ROUTER_SERVICE_NAME,
  RouterReason,
  RouterRoute,
  WATCHED_PATHS,
} from "./constants.js";
import type { CredentialBook } from "./credential-book.js";
import { Admission, type Interceptor, PlanLimitVerdict } from "./interceptor.js";
import { RouterMessage } from "./messages.js";
import { type MeterFeed, worstUtilization } from "./meter-feed.js";
import { type PlanLimitSignal, PlanWindow, readPlanLimit } from "./plan-limit.js";
import type { RouterLog, RouterStateFile } from "./router-events.js";

const HTTP_FORBIDDEN = 403;
const HTTP_BAD_REQUEST = 400;
const HTTP_BAD_GATEWAY = 502;
const HTTP_TOO_MANY_REQUESTS = 429;
const LOOPBACK_ADDRESSES: readonly string[] = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

/** "Hop-by-hop" headers: they are not forwarded in either direction. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

export interface RouterServerDeps {
  readonly port: number;
  readonly clock: ClockPort;
  /** FIXED Anthropic destination (the production constant; only tests and lab runs put a local server here). */
  readonly anthropicBaseUrl: string;
  readonly capacity: ClaudeCapacity;
  readonly log: RouterLog;
  readonly state: RouterStateFile;
  /** The gate that holds, swaps and repeats on a plan limit. Absent = the router only forwards and records. */
  readonly interceptor?: InterceptorWiring;
}

/** What the router needs from the interceptor side; every piece is a port so tests can fake it. */
export interface InterceptorWiring {
  readonly gate: Interceptor;
  readonly credentials: CredentialBook;
  readonly meterFeed: MeterFeed | null;
}

/** A request body is held in memory (to be repeated) up to this size; bigger ones stream straight through. */
const MAX_REPLAYABLE_BODY_BYTES = 24 * 1024 * 1024;
/** All held request bodies together stay under this; the rest of the requests stream straight through. */
const MAX_HELD_BODIES_BYTES = 256 * 1024 * 1024;
/** A refused answer is small; this much of it is kept to be handed back untouched. */
const MAX_REFUSAL_BYTES = 256 * 1024;
const MAX_REPEATS = 3;
const BEARER_PREFIX = "Bearer ";

interface HeldBody {
  /** The whole body; null = it was too big and `replay` streams it. */
  readonly buffer: Buffer | null;
  readonly replay: Readable;
}

/** Reads the request body into memory up to the limit; past it, hands over a stream with everything read so far. */
function holdBody(req: IncomingMessage, limit: number): Promise<HeldBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let spill: PassThrough | null = null;
    req.on("data", (chunk: Buffer) => {
      if (spill !== null) {
        if (!spill.write(chunk)) req.pause();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
      if (size <= limit) return;
      const stream = new PassThrough();
      spill = stream;
      stream.on("drain", () => req.resume());
      for (const held of chunks) stream.write(held);
      chunks.length = 0;
      resolve({ buffer: null, replay: stream });
    });
    req.on("end", () => {
      if (spill !== null) spill.end();
      else resolve({ buffer: Buffer.concat(chunks), replay: Readable.from([]) });
    });
    req.on("error", (error) => {
      spill?.destroy(error);
      reject(error);
    });
  });
}

interface RefusedAnswer {
  readonly status: number;
  readonly headers: string[];
  readonly body: Buffer;
}

/** Keeps the refused answer (status, headers as they came, small body) so it can be handed to the client untouched. */
function holdAnswer(upstream: IncomingMessage): Promise<RefusedAnswer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let truncated = false;
    const finish = (): void =>
      resolve({
        status: upstream.statusCode ?? HTTP_BAD_GATEWAY,
        headers: flatHeaders(upstream, truncated),
        body: Buffer.concat(chunks),
      });
    upstream.on("data", (chunk: Buffer) => {
      if (size + chunk.length > MAX_REFUSAL_BYTES) {
        truncated = true;
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    upstream.on("end", finish);
    upstream.on("error", finish);
    upstream.on("aborted", finish);
  });
}

function windowName(window: PlanWindow): "five-hour" | "week" {
  return window === PlanWindow.FiveHour ? "five-hour" : "week";
}

function errorBody(message: string): string {
  return JSON.stringify({ type: "error", error: { type: "api_error", message } });
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" });
  res.end(errorBody(message));
}

/** Client headers without the hop-by-hop ones, in the shape `http.request` accepts. */
function forwardableHeaders(headers: IncomingHttpHeaders, drop: ReadonlySet<string>): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || drop.has(name)) continue;
    result[name] = value;
  }
  return result;
}

/** Pipes the upstream response to the client: headers as they came (content-encoding included), no decoding, no buffering. */
function flatHeaders(upstream: IncomingMessage, dropLength = false): string[] {
  const raw = upstream.rawHeaders;
  const flat: string[] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index];
    const value = raw[index + 1];
    if (name === undefined || value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
    if (dropLength && name.toLowerCase() === "content-length") continue;
    flat.push(name, value);
  }
  return flat;
}

function pipeResponse(upstream: IncomingMessage, res: ServerResponse): void {
  const flat = flatHeaders(upstream);
  res.writeHead(upstream.statusCode ?? HTTP_BAD_GATEWAY, flat);
  res.flushHeaders();
  upstream.on("error", () => res.destroy());
  upstream.on("aborted", () => res.destroy());
  upstream.pipe(res);
}

function requestUpstream(
  base: URL,
  agent: HttpAgent | HttpsAgent,
  method: string,
  pathAndQuery: string,
  headers: OutgoingHttpHeaders,
  body: Readable,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const send = base.protocol === "https:" ? httpsRequest : httpRequest;
    const upstream = send(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port === "" ? undefined : Number(base.port),
        method,
        path: pathAndQuery,
        headers,
        agent,
        signal,
      },
      resolve,
    );
    upstream.on("error", reject);
    body.on("error", () => upstream.destroy());
    body.pipe(upstream);
  });
}

/**
 * Local router of Claude Code. From the BIRTH of the session (ANTHROPIC_BASE_URL) it forwards everything to Anthropic
 * with the client headers intact: the OAuth credential the client re-reads on every request passes without being read,
 * stored, logged or changed. Responses stream through without buffering. For `POST /v1/messages` and
 * `/v1/messages/count_tokens` it also looks at the response headers: when Anthropic answers with a PLAN limit it
 * attributes the 429 to the account that SENT the request and records why nothing else was done (the swap itself is
 * decided by auto-swap, not here). The 429 always reaches the client untouched.
 */
export class RouterServer {
  private server: Server | null = null;
  private boundPort = 0;
  private readonly startedAt: Date;
  private readonly anthropic: URL;
  private readonly anthropicAgent: HttpAgent | HttpsAgent;
  private lastDecision: { at: Date; route: RouterRoute; reason: RouterReason; path: string } | null = null;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly deps: RouterServerDeps) {
    this.startedAt = deps.clock.now();
    this.anthropic = new URL(deps.anthropicBaseUrl);
    this.anthropicAgent =
      this.anthropic.protocol === "https:"
        ? new HttpsAgent({ keepAlive: true })
        : new HttpAgent({ keepAlive: true });
  }

  /** Starts on 127.0.0.1 and returns the port (the requested one, or the random one when 0). */
  async start(): Promise<number> {
    const server = createServer((req, res) => {
      void this.handle(req, res).catch(() => sendError(res, HTTP_BAD_GATEWAY, RouterMessage.Internal));
    });
    server.requestTimeout = 0;
    server.on("connection", (socket) => socket.setNoDelay(true));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.deps.port, ROUTER_HOST, () => resolve());
    });
    this.server = server;
    const address = server.address();
    this.boundPort = typeof address === "object" && address !== null ? address.port : this.deps.port;
    await this.persist();
    return this.boundPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled([...this.pending]);
    this.anthropicAgent.destroy();
  }

  private isSafe(req: IncomingMessage): boolean {
    const remote = req.socket.remoteAddress;
    if (remote === undefined || !LOOPBACK_ADDRESSES.includes(remote)) return false;
    if (req.headers.origin !== undefined) return false;
    const host = req.headers.host;
    return host === `127.0.0.1:${this.boundPort}` || host === `localhost:${this.boundPort}`;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isSafe(req)) {
      sendError(res, HTTP_FORBIDDEN, RouterMessage.Forbidden);
      return;
    }
    const target = req.url ?? "";
    if (!target.startsWith("/")) {
      sendError(res, HTTP_BAD_REQUEST, RouterMessage.RelativePathsOnly);
      return;
    }
    const pathname = target.split("?")[0] ?? "";
    if (req.method === "GET" && pathname === ROUTER_HEALTH_PATH) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, service: ROUTER_SERVICE_NAME }));
      return;
    }
    const watched = req.method === "POST" && WATCHED_PATHS.includes(pathname) ? pathname : null;
    const wiring = this.deps.interceptor;
    const authorization = req.headers.authorization;
    if (
      watched !== null &&
      wiring?.gate.enabled === true &&
      authorization?.startsWith(BEARER_PREFIX) === true &&
      this.heldBytes < MAX_HELD_BODIES_BYTES
    ) {
      await this.forwardThroughGate(req, res, target, watched, wiring);
      return;
    }
    await this.forward(req, res, target, watched);
  }

  private heldBytes = 0;

  /**
   * The request goes through the gate: held while its account is being swapped, repeated with the new credential
   * when the answer is a plan limit, and answered with Anthropic's own 429 when the swap did not happen in time.
   * Anything unexpected before an answer is sent falls back to the plain passthrough (fail-open).
   */
  private async forwardThroughGate(
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    watched: string,
    wiring: InterceptorWiring,
  ): Promise<void> {
    const held = await holdBody(req, MAX_REPLAYABLE_BODY_BYTES);
    if (held.buffer === null) {
      await this.forward(req, res, target, watched, held.replay);
      return;
    }
    const buffer = held.buffer;
    this.heldBytes += buffer.length;
    try {
      await this.passThroughGate(req, res, target, watched, wiring, buffer);
    } catch {
      if (!res.headersSent && !res.destroyed)
        await this.forward(req, res, target, watched, Readable.from([buffer]));
      else if (!res.writableEnded) res.destroy();
    } finally {
      this.heldBytes -= buffer.length;
    }
  }

  private async passThroughGate(
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    watched: string,
    wiring: InterceptorWiring,
    buffer: Buffer,
  ): Promise<void> {
    const { gate, credentials, meterFeed } = wiring;
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const startedAt = this.deps.clock.now().getTime();
    const active = await this.deps.capacity.activeAccountId().catch(() => null);
    const original = req.headers.authorization ?? "";
    let owner = (await credentials.ownerOf(original.slice(BEARER_PREFIX.length)).catch(() => null)) ?? active;
    let authorization = original;
    if (!gate.covers(owner, active)) {
      await this.forward(req, res, target, watched, Readable.from([buffer]));
      return;
    }
    for (let attempt = 1; ; attempt += 1) {
      const admission = await gate.admit(owner, startedAt, abort.signal);
      if (abort.signal.aborted) return;
      if (admission === Admission.GoWithNewCredential) {
        const fresh = await credentials.slotCredential();
        if (fresh !== null) {
          authorization = `${BEARER_PREFIX}${fresh.bearer}`;
          owner = (await this.deps.capacity.activeAccountId().catch(() => null)) ?? owner;
        }
      }
      let upstream: IncomingMessage;
      try {
        const headers = {
          ...forwardableHeaders(req.headers, new Set(["host", "authorization"])),
          host: this.anthropic.host,
          authorization,
        };
        upstream = await requestUpstream(
          this.anthropic,
          this.anthropicAgent,
          req.method ?? "POST",
          target,
          headers,
          Readable.from([buffer]),
          abort.signal,
        );
      } catch {
        if (abort.signal.aborted) return;
        this.decide(RouterReason.UpstreamError, watched, HTTP_BAD_GATEWAY);
        sendError(res, HTTP_BAD_GATEWAY, RouterMessage.UpstreamUnreachable);
        return;
      }
      const status = upstream.statusCode ?? HTTP_BAD_GATEWAY;
      const limit = readPlanLimit(status, upstream.headers);
      if (limit === null) {
        this.decide(
          status === HTTP_TOO_MANY_REQUESTS
            ? RouterReason.RateLimitNotPlan
            : attempt > 1
              ? RouterReason.PlanLimitRetried
              : RouterReason.Default,
          watched,
          status,
        );
        if (status >= 200 && status < 300 && owner !== null) {
          void meterFeed?.record(owner, upstream.headers);
          gate.onUtilization(owner, worstUtilization(upstream.headers));
        }
        pipeResponse(upstream, res);
        return;
      }
      const refused = await holdAnswer(upstream);
      const verdict =
        attempt > MAX_REPEATS
          ? PlanLimitVerdict.GiveUp
          : await gate.onPlanLimit(owner, windowName(limit.window), limit.resetsAt, startedAt, abort.signal);
      if (abort.signal.aborted) return;
      const fresh = verdict === PlanLimitVerdict.Retry ? await credentials.slotCredential() : null;
      if (fresh === null) {
        this.decide(RouterReason.PlanLimitGaveUp, watched, refused.status);
        res.writeHead(refused.status, refused.headers);
        res.end(refused.body);
        return;
      }
      authorization = `${BEARER_PREFIX}${fresh.bearer}`;
      owner = (await this.deps.capacity.activeAccountId().catch(() => null)) ?? owner;
    }
  }

  /** Plain passthrough to Anthropic, streaming both ways. `watched` is the path whose response is also inspected. */
  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    watched: string | null,
    body: Readable = req,
  ): Promise<void> {
    const abort = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    // Who the active account was when the request LEFT: a 429 that comes back later belongs to the credential used
    // here, even if a hot swap has already put another account in the slot. Only awaited if a 429 arrives.
    const sentWith = watched === null ? null : this.deps.capacity.activeAccountId().catch(() => null);
    let upstream: IncomingMessage;
    try {
      const headers = { ...forwardableHeaders(req.headers, new Set(["host"])), host: this.anthropic.host };
      upstream = await requestUpstream(
        this.anthropic,
        this.anthropicAgent,
        req.method ?? "GET",
        target,
        headers,
        body,
        abort.signal,
      );
    } catch {
      if (abort.signal.aborted) return;
      if (watched !== null) this.decide(RouterReason.UpstreamError, watched, HTTP_BAD_GATEWAY);
      sendError(res, HTTP_BAD_GATEWAY, RouterMessage.UpstreamUnreachable);
      return;
    }
    if (watched !== null && sentWith !== null) this.inspect(upstream, watched, sentWith);
    pipeResponse(upstream, res);
  }

  /** Records what the response means. The response itself is piped to the client right after, untouched. */
  private inspect(upstream: IncomingMessage, path: string, sentWith: Promise<AccountId | null>): void {
    const status = upstream.statusCode ?? HTTP_BAD_GATEWAY;
    const signal = readPlanLimit(status, upstream.headers);
    if (signal === null) {
      this.decide(
        status === HTTP_TOO_MANY_REQUESTS ? RouterReason.RateLimitNotPlan : RouterReason.Default,
        path,
        status,
      );
      return;
    }
    this.track(this.classifyPlanLimit(signal, sentWith).then((reason) => this.decide(reason, path, status)));
  }

  /**
   * The 429 is of the account that sent the request (`sentWith`), not of the one that is active now. If the slot
   * changed mid-flight, the observation stays with the old account and `assess` judges the current active account only
   * by its measured state.
   */
  private async classifyPlanLimit(
    signal: PlanLimitSignal,
    sentWith: Promise<AccountId | null>,
  ): Promise<RouterReason> {
    try {
      const accountId = (await sentWith) ?? (await this.deps.capacity.activeAccountId());
      if (accountId === null) return RouterReason.PlanLimitUndecidable;
      const observation: BlockObservation = { accountId, observedAt: this.deps.clock.now(), signal };
      const verdict = await this.deps.capacity.assess(observation);
      if (!verdict.decided) return RouterReason.PlanLimitUndecidable;
      return verdict.noSlack && verdict.activeBlocked
        ? RouterReason.PlanLimitNoSlackPassthrough
        : RouterReason.PlanLimitSlackAvailable;
    } catch {
      // Deciding is observation only: a failure here must never reach the client or the process.
      return RouterReason.PlanLimitUndecidable;
    }
  }

  private decide(reason: RouterReason, path: string, status: number): void {
    const at = this.deps.clock.now();
    this.lastDecision = { at, route: RouterRoute.Anthropic, reason, path };
    this.track(
      this.deps.log.append({ at: at.toISOString(), route: RouterRoute.Anthropic, reason, path, status }),
    );
    this.track(this.persist());
  }

  /** Background work (log, state): `stop` waits for it so no write is left half done. */
  private track(work: Promise<unknown>): void {
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private persist(): Promise<void> {
    return this.deps.state.write({
      version: 1,
      pid: process.pid,
      port: this.boundPort,
      startedAt: this.startedAt.toISOString(),
      lastDecision:
        this.lastDecision === null
          ? null
          : {
              at: this.lastDecision.at.toISOString(),
              route: this.lastDecision.route,
              reason: this.lastDecision.reason,
              path: this.lastDecision.path,
            },
    });
  }
}
