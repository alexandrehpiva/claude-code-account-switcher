// Fake Anthropic for the smoke test of `cca router`: a local server that records what it receives and answers by a
// header the test sends, so the router can be exercised with no network.
//
//   node scripts/smoke-fake-anthropic.mjs <port-file> <requests-file> <release-file>
//
// It listens on 127.0.0.1 on a free port (written to <port-file>) and appends one JSON line per request to
// <requests-file> (method, url, selected header values, body size and sha256; never printed anywhere else).
// The `x-fake-mode` request header picks the answer:
//   plan-limit  429 with the unified rate-limit headers of a five-hour plan limit
//   burst       429 without them (a plain rate limit)
//   sse         200 server-sent events, one every 300 ms
//   hold        waits until <release-file> exists, then answers like plan-limit
//   (none)      200 JSON that echoes the body size
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";

const [portFile, requestsFile, releaseFile] = process.argv.slice(2);
if (portFile === undefined || requestsFile === undefined || releaseFile === undefined) {
  console.error("usage: smoke-fake-anthropic.mjs <port-file> <requests-file> <release-file>");
  process.exit(2);
}

const PLAN_LIMIT_HEADERS = {
  "content-type": "application/json",
  "anthropic-ratelimit-unified-status": "rejected",
  "anthropic-ratelimit-unified-representative-claim": "five_hour",
  "anthropic-ratelimit-unified-reset": String(Math.floor(Date.now() / 1000) + 3 * 3600),
  "x-fake-upstream": "1",
};
const PLAN_LIMIT_BODY = JSON.stringify({
  type: "error",
  error: { type: "rate_limit_error", message: "usage limit reached" },
});

function planLimit(res) {
  res.writeHead(429, PLAN_LIMIT_HEADERS);
  res.end(PLAN_LIMIT_BODY);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    appendFileSync(
      requestsFile,
      `${JSON.stringify({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        authorization: req.headers.authorization ?? null,
        anthropicBeta: req.headers["anthropic-beta"] ?? null,
        custom: req.headers["x-smoke-custom"] ?? null,
        bodyBytes: body.length,
        bodySha256: createHash("sha256").update(body).digest("hex"),
      })}\n`,
    );
    const mode = req.headers["x-fake-mode"];
    if (mode === "plan-limit") return planLimit(res);
    if (mode === "burst") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "2", "x-fake-upstream": "1" });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');
      return;
    }
    if (mode === "sse") {
      res.writeHead(200, { "content-type": "text/event-stream", "x-fake-upstream": "1" });
      let sent = 0;
      const timer = setInterval(() => {
        sent += 1;
        res.write(`event: tick\ndata: {"n":${sent}}\n\n`);
        if (sent === 4) {
          clearInterval(timer);
          res.end();
        }
      }, 300);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (mode === "hold") {
      const wait = setInterval(() => {
        if (!existsSync(releaseFile)) return;
        clearInterval(wait);
        planLimit(res);
      }, 50);
      res.on("close", () => clearInterval(wait));
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "x-fake-upstream": "1" });
    res.end(JSON.stringify({ ok: true, receivedBytes: body.length }));
  });
});

server.listen(0, "127.0.0.1", () => {
  writeFileSync(portFile, String(server.address().port));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
