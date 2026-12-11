import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InterceptorEventKind } from "../src/router/interceptor.js";
import { makeSandbox, type Sandbox } from "./registry-support.js";
import { GATE_SECRETS, makeRig, NEW, OLD, type Rig, TOKEN_OLD } from "./router-gate-support.js";
import { messagesBody, PLAN_LIMIT_BODY, PLAN_LIMIT_HEADERS, send } from "./router-support.js";

/** 20 agents at once against a fake Anthropic whose old account is out of plan. */
const CLIENTS = 20;
const MESSAGES = "/v1/messages?beta=true";

let box: Sandbox;
let rig: Rig | undefined;

beforeEach(async () => {
  box = await makeSandbox();
});

afterEach(async () => {
  await rig?.stop();
  rig = undefined;
  await box.cleanup();
});

function call(port: number, token: string, text: string) {
  const started = Date.now();
  return send(port, {
    method: "POST",
    path: MESSAGES,
    headers: {
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token}`,
      "anthropic-beta": "oauth-2025-04-20",
      "content-type": "application/json",
    },
    body: messagesBody(text),
  }).then((reply) => ({ reply, ms: Date.now() - started }));
}

const burst = (r: Rig, count = CLIENTS, token = TOKEN_OLD) =>
  Promise.all(Array.from({ length: count }, (_, index) => call(r.port, token, `agent ${index}`)));

const count = (r: Rig, kind: string) => r.events.filter((event) => event.kind === kind).length;

describe("interceptor under load", () => {
  it("overflow with a free account: 20 clients, one swap, every client served", async () => {
    rig = await makeRig(box, { upstreamDelayMs: 30 });
    rig.swap.delayMs = 150;
    const results = await burst(rig);
    expect(results.map((result) => result.reply.status)).toEqual(Array(CLIENTS).fill(200));
    expect(rig.swap.runs).toBe(1);
    expect(rig.capacity.active).toBe(NEW);
    expect(rig.alerts.texts).toEqual([]);
    expect(rig.holds.recorded[0]).toEqual({ account: OLD, window: "five-hour" });
    // Nothing is sent a second time with the old credential once the account is held: the first wave only.
    expect(rig.arrivals.filter((auth) => auth === `Bearer ${TOKEN_OLD}`).length).toBeLessThanOrEqual(CLIENTS);
  });

  it("requests that arrive while the swap runs wait in the gate and never reach Anthropic with the old account", async () => {
    rig = await makeRig(box);
    rig.swap.delayMs = 400;
    const first = call(rig.port, TOKEN_OLD, "first");
    await new Promise((resolve) => setTimeout(resolve, 100));
    const arrivalsBefore = rig.arrivals.length;
    const late = await burst(rig, CLIENTS);
    expect((await first).reply.status).toBe(200);
    expect(late.every((result) => result.reply.status === 200)).toBe(true);
    // The late wave: held, then sent with the new credential; none of it hit the old account.
    const lateArrivals = rig.arrivals.slice(arrivalsBefore);
    expect(lateArrivals.filter((auth) => auth === `Bearer ${TOKEN_OLD}`)).toEqual([]);
    expect(rig.swap.runs).toBe(1);
  });

  it("overflow with no free account: every client gets the original 429 and the owner is told once", async () => {
    rig = await makeRig(box);
    rig.swap.succeeds = false;
    rig.swap.delayMs = 50;
    const results = await burst(rig);
    for (const { reply } of results) {
      expect(reply.status).toBe(429);
      expect(reply.body.toString()).toBe(PLAN_LIMIT_BODY);
      expect(reply.headers["anthropic-ratelimit-unified-status"]).toBe("rejected");
    }
    expect(rig.swap.runs).toBe(1);
    expect(rig.alerts.texts).toHaveLength(1);
    expect(rig.alerts.texts[0]).toContain(OLD);
    // A second wave inside the cooldown goes straight through: no new swap run, no second message.
    const second = await burst(rig, 5);
    expect(second.every((result) => result.reply.status === 429)).toBe(true);
    expect(rig.swap.runs).toBe(1);
    expect(rig.alerts.texts).toHaveLength(1);
  });

  it("slow swap: clients wait for it (within the limit) and are served", async () => {
    rig = await makeRig(box);
    rig.swap.delayMs = 1500;
    const results = await burst(rig);
    expect(results.every((result) => result.reply.status === 200)).toBe(true);
    expect(Math.min(...results.map((result) => result.ms))).toBeGreaterThanOrEqual(1400);
    expect(rig.swap.runs).toBe(1);
  });

  it("swap that fails: nobody hangs, 429 returned, one message", async () => {
    rig = await makeRig(box);
    rig.swap.throws = true;
    const results = await burst(rig);
    expect(results.every((result) => result.reply.status === 429)).toBe(true);
    expect(rig.swap.runs).toBe(1);
    expect(rig.alerts.texts).toHaveLength(1);
    expect(count(rig, InterceptorEventKind.SwapFailed)).toBe(1);
  });

  it("queue timeout: no client waits much longer than the limit, the 429 reaches it, the swap still runs once", async () => {
    rig = await makeRig(box, { config: { maxWaitSeconds: 1 } });
    rig.swap.delayMs = 3000;
    const results = await burst(rig);
    for (const { reply, ms } of results) {
      expect(reply.status).toBe(429);
      expect(ms).toBeLessThan(2500);
    }
    expect(rig.swap.runs).toBe(1);
    expect(count(rig, InterceptorEventKind.QueueTimeout)).toBeGreaterThan(0);
  });

  it("overflow in the middle of a burst: early, in-flight and late requests are all served by one swap", async () => {
    rig = await makeRig(box, { upstreamDelayMs: 80 });
    rig.swap.delayMs = 200;
    const waves: Array<ReturnType<typeof call>> = [];
    for (let index = 0; index < CLIENTS; index += 1) {
      waves.push(call(rig.port, TOKEN_OLD, `mid ${index}`));
      if (index % 5 === 4) await new Promise((resolve) => setTimeout(resolve, 60));
    }
    const results = await Promise.all(waves);
    expect(results.every((result) => result.reply.status === 200)).toBe(true);
    expect(rig.swap.runs).toBe(1);
  });

  it("a session of another account is left alone: no hold, no swap, no credential change", async () => {
    rig = await makeRig(box);
    rig.capacity.active = NEW;
    const reply = await call(rig.port, TOKEN_OLD, "other account");
    expect(reply.reply.status).toBe(429);
    expect(rig.swap.runs).toBe(0);
    expect(rig.arrivals).toEqual([`Bearer ${TOKEN_OLD}`]);
  });

  it("preventive: a 200 at 99.5% asks for the swap before any 429, and the usage reaches the meter file", async () => {
    rig = await makeRig(box);
    rig.anthropic.respond = (_req, res) => {
      res.writeHead(200, {
        "content-type": "application/json",
        "anthropic-ratelimit-unified-5h-utilization": "0.995",
        "anthropic-ratelimit-unified-5h-reset": "1798588800",
        "anthropic-ratelimit-unified-7d-utilization": "0.2",
        "anthropic-ratelimit-unified-status": "allowed_warning",
      });
      res.end("{}");
    };
    const reply = await call(rig.port, TOKEN_OLD, "near the edge");
    expect(reply.reply.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rig.swap.runs).toBe(1);
    expect(count(rig, InterceptorEventKind.Preventive)).toBe(1);
    const text = await readFile(join(box.home, "meter-input", `${OLD}.txt`), "utf8");
    expect(text).toContain("anthropic-ratelimit-unified-5h-utilization: 0.995");
    expect(text).not.toMatch(/sk-ant|authorization/i);
  });

  it("never writes a credential to the log, the state file or the meter input", async () => {
    rig = await makeRig(box);
    await burst(rig, 5);
    const files = [box.paths.routerLogFile, box.paths.routerStateFile];
    const meterDir = join(box.home, "meter-input");
    for (const name of await readdir(meterDir).catch(() => [])) files.push(join(meterDir, name));
    for (const file of files) {
      const text = await readFile(file, "utf8").catch(() => "");
      for (const secret of GATE_SECRETS) expect(text).not.toContain(secret);
    }
  });

  it("a request without a bearer token (API key) is forwarded as it is", async () => {
    rig = await makeRig(box);
    const reply = await send(rig.port, {
      method: "POST",
      path: MESSAGES,
      headers: {
        host: `127.0.0.1:${rig.port}`,
        "x-api-key": "fictional-key",
        "content-type": "application/json",
      },
      body: messagesBody("api key"),
    });
    expect(reply.status).toBe(200);
    expect(rig.swap.runs).toBe(0);
  });

  it("a 429 that is not a plan limit and a server error pass through without a swap", async () => {
    rig = await makeRig(box);
    rig.anthropic.respond = (_req, res) => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end("{}");
    };
    expect((await call(rig.port, TOKEN_OLD, "burst")).reply.status).toBe(429);
    rig.anthropic.respond = (_req, res) => {
      res.writeHead(500);
      res.end("{}");
    };
    expect((await call(rig.port, TOKEN_OLD, "boom")).reply.status).toBe(500);
    expect(rig.swap.runs).toBe(0);
  });

  it("Anthropic unreachable: a clear 502, nobody hangs", async () => {
    rig = await makeRig(box);
    await rig.anthropic.close();
    expect((await call(rig.port, TOKEN_OLD, "down")).reply.status).toBe(502);
    rig.anthropic = new (await import("./router-support.js")).FakeHttpService();
  });

  it("when the new account is also out of plan the client gets the 429, not a loop", async () => {
    rig = await makeRig(box);
    rig.anthropic.respond = (_req, res) => {
      res.writeHead(429, PLAN_LIMIT_HEADERS);
      res.end(PLAN_LIMIT_BODY);
    };
    const reply = await call(rig.port, TOKEN_OLD, "everything is out");
    expect(reply.reply.status).toBe(429);
    expect(rig.swap.runs).toBeLessThanOrEqual(2);
  });
});
