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
import type { Readable } from "node:stream";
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
import { RouterMessage } from "./messages.js";
import { type PlanLimitSignal, readPlanLimit } from "./plan-limit.js";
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
function pipeResponse(upstream: IncomingMessage, res: ServerResponse): void {
  const raw = upstream.rawHeaders;
  const flat: string[] = [];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const name = raw[index];
    const value = raw[index + 1];
    if (name === undefined || value === undefined || HOP_BY_HOP.has(name.toLowerCase())) continue;
    flat.push(name, value);
  }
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
    await this.forward(
      req,
      res,
      target,
      req.method === "POST" && WATCHED_PATHS.includes(pathname) ? pathname : null,
    );
  }

  /** Plain passthrough to Anthropic, streaming both ways. `watched` is the path whose response is also inspected. */
  private async forward(
    req: IncomingMessage,
    res: ServerResponse,
    target: string,
    watched: string | null,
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
        req,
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
