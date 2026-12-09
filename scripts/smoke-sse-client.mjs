// Client of the smoke test: proves that a response is streamed through the router and not buffered.
//
//   node scripts/smoke-sse-client.mjs <port> <path>
//
// Sends a POST with `x-fake-mode: sse` to 127.0.0.1:<port> and prints `first=<ms> total=<ms> chunks=<n>`: the time
// until the first chunk arrived, the time until the end, and how many chunks there were.
import { request } from "node:http";

const [portText, path] = process.argv.slice(2);
const port = Number(portText);
const started = Date.now();
let first = null;
let chunks = 0;
const req = request(
  {
    host: "127.0.0.1",
    port,
    method: "POST",
    path,
    headers: { host: `127.0.0.1:${port}`, "x-fake-mode": "sse", "content-type": "application/json" },
  },
  (res) => {
    res.on("data", () => {
      chunks += 1;
      first ??= Date.now() - started;
    });
    res.on("end", () => {
      console.log(`first=${first} total=${Date.now() - started} chunks=${chunks}`);
    });
  },
);
req.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});
req.end("{}");
