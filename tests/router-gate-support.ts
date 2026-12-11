import type { IncomingMessage, ServerResponse } from "node:http";
import { systemClock } from "../src/core/types.js";
import type { CredentialBook } from "../src/router/credential-book.js";
import {
  type Alerter,
  type HoldBook,
  Interceptor,
  type InterceptorEvent,
  type SwapAttempt,
  type SwapTrigger,
} from "../src/router/interceptor.js";
import { MeterFeed } from "../src/router/meter-feed.js";
import { INTERCEPTOR_DEFAULTS, type InterceptorConfig } from "../src/router/router-config.js";
import { RouterLog, RouterStateFile } from "../src/router/router-events.js";
import { RouterServer } from "../src/router/router-server.js";
import type { Sandbox } from "./registry-support.js";
import { FakeCapacity, FakeHttpService, PLAN_LIMIT_BODY, PLAN_LIMIT_HEADERS } from "./router-support.js";

/** FICTIONAL tokens: the router must carry them to the fake Anthropic and never to a log or a file. */
export const TOKEN_OLD = "sk-ant-oat01-FICTIONAL-old-account";
export const TOKEN_NEW = "sk-ant-oat01-FICTIONAL-new-account";
export const GATE_SECRETS = [TOKEN_OLD, TOKEN_NEW];

export const OLD = "work-a";
export const NEW = "work-b";

/** Swap whose result and duration the test controls. */
export class FakeSwap implements SwapTrigger {
  runs = 0;
  delayMs = 0;
  /** true = the slot ends up on `NEW`; false = nothing changes (no account with room). */
  succeeds = true;
  throws = false;
  constructor(private readonly capacity: FakeCapacity) {}

  async run(): Promise<SwapAttempt> {
    this.runs += 1;
    await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.throws) throw new Error("boom");
    if (this.succeeds) {
      this.capacity.active = NEW;
      return { outcome: "committed", journalId: "journal-test-1", detail: "swap/exit-blocked" };
    }
    return { outcome: null, journalId: null, detail: "wait/no-candidate" };
  }
}

export class MemoryHolds implements HoldBook {
  readonly recorded: Array<{ account: string; window: string }> = [];
  async record(account: string, window: "five-hour" | "week"): Promise<void> {
    this.recorded.push({ account, window });
  }
  async isHeld(): Promise<boolean> {
    return false;
  }
}

export class CountingAlerter implements Alerter {
  readonly texts: string[] = [];
  private readonly keys = new Set<string>();
  async once(key: string, text: string): Promise<void> {
    if (this.keys.has(key)) return;
    this.keys.add(key);
    this.texts.push(text);
  }
}

class FakeCredentials implements CredentialBook {
  constructor(private readonly capacity: FakeCapacity) {}
  async slotCredential(): Promise<{ bearer: string }> {
    return { bearer: this.capacity.active === OLD ? TOKEN_OLD : TOKEN_NEW };
  }
  async ownerOf(bearer: string): Promise<string | null> {
    return bearer === TOKEN_OLD ? OLD : bearer === TOKEN_NEW ? NEW : null;
  }
  invalidate(): void {}
}

export interface Rig {
  readonly router: RouterServer;
  readonly port: number;
  readonly anthropic: FakeHttpService;
  readonly capacity: FakeCapacity;
  readonly swap: FakeSwap;
  readonly alerts: CountingAlerter;
  readonly events: InterceptorEvent[];
  readonly holds: MemoryHolds;
  /** Authorization headers that reached the fake Anthropic, in order. */
  readonly arrivals: string[];
  stop(): Promise<void>;
}

export interface RigOptions {
  readonly config?: Partial<InterceptorConfig>;
  /** Delay (ms) before the fake Anthropic answers. */
  readonly upstreamDelayMs?: number;
}

/** The fake Anthropic: the old token is out of plan (429), the new one is served (200). */
export function respondByToken(
  arrivals: string[],
  delayMs: number,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const auth = req.headers.authorization ?? "";
    arrivals.push(auth);
    setTimeout(() => {
      if (auth === `Bearer ${TOKEN_OLD}`) {
        res.writeHead(429, PLAN_LIMIT_HEADERS);
        res.end(PLAN_LIMIT_BODY);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: "ok" }));
    }, delayMs);
  };
}

export async function makeRig(box: Sandbox, options: RigOptions = {}): Promise<Rig> {
  const anthropic = new FakeHttpService();
  await anthropic.listen();
  const arrivals: string[] = [];
  anthropic.respond = respondByToken(arrivals, options.upstreamDelayMs ?? 0);
  const capacity = new FakeCapacity();
  capacity.active = OLD;
  const swap = new FakeSwap(capacity);
  const alerts = new CountingAlerter();
  const holds = new MemoryHolds();
  const events: InterceptorEvent[] = [];
  const credentials = new FakeCredentials(capacity);
  const gate = new Interceptor({
    clock: systemClock,
    config: { ...INTERCEPTOR_DEFAULTS, releaseSpacingMs: 5, ...options.config },
    swap,
    holds,
    alert: alerts,
    activeAccount: () => capacity.activeAccountId(),
    invalidate: () => credentials.invalidate(),
    log: (event) => events.push(event),
  });
  const router = new RouterServer({
    port: 0,
    clock: systemClock,
    anthropicBaseUrl: `http://127.0.0.1:${anthropic.port}`,
    capacity,
    log: new RouterLog(box.paths.routerLogFile),
    state: new RouterStateFile(box.paths.routerStateFile),
    interceptor: {
      gate,
      credentials,
      meterFeed: new MeterFeed(`${box.home}/meter-input`, systemClock),
    },
  });
  const port = await router.start();
  return {
    router,
    port,
    anthropic,
    capacity,
    swap,
    alerts,
    events,
    holds,
    arrivals,
    stop: async () => {
      await router.stop();
      await anthropic.close();
    },
  };
}
