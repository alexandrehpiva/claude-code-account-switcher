import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fetchRouterHealth } from "../src/router/router-probe.js";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()?.();
});

async function serve(status: number, body: string): Promise<number> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
}

describe("router: health probe", () => {
  it("given a router answering its health body, when probed, then it is up", async () => {
    const port = await serve(200, JSON.stringify({ ok: true, service: "cca-router" }));
    expect(await fetchRouterHealth.health(port)).toEqual({ up: true });
  });

  it("given another service on the port, when probed, then it is not the router", async () => {
    const port = await serve(200, JSON.stringify({ ok: true, service: "something-else" }));
    expect(await fetchRouterHealth.health(port)).toEqual({ up: false });
  });

  it("given a non-200 answer, when probed, then it is down", async () => {
    const port = await serve(500, "{}");
    expect(await fetchRouterHealth.health(port)).toEqual({ up: false });
  });

  it("given nothing listening, when probed, then it is down", async () => {
    const port = await serve(200, "{}");
    await closers.pop()?.();
    expect(await fetchRouterHealth.health(port)).toEqual({ up: false });
  });
});
