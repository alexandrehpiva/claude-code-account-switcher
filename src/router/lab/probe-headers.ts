/**
 * Router lab, checks 1 and 2: what does `claude` send to a local ANTHROPIC_BASE_URL?
 *
 * Usage: CCA_LAB_CLAUDE_BIN=<binary> [PROBE_EXTRA_ENV='{"VAR":"1"}'] node dist/router/lab/probe-headers.js
 * Temporary folder, temporary HOME and CLAUDE_CONFIG_DIR, FICTIONAL OAuth credential in `.credentials.json`, local
 * server on 127.0.0.1. No Keychain, network or real account. It prints header NAMES only, the scheme of the
 * authorization header and a label of the token (never the value) and the `anthropic-beta` list.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { labClaudeBinary } from "../../guard/lab-contract.js";

const TURN_TIMEOUT_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function sse(response: import("node:http").ServerResponse): void {
  const message = {
    id: "msg_probe",
    type: "message",
    role: "assistant",
    model: "claude-probe",
    content: [] as unknown[],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const send = (event: string, data: unknown): void => {
    response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  send("message_start", { type: "message_start", message });
  send("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  });
  send("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "ok" },
  });
  send("content_block_stop", { type: "content_block_stop", index: 0 });
  send("message_delta", {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 1 },
  });
  send("message_stop", { type: "message_stop" });
  response.end();
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-probe-"));
  const configDir = join(root, "slot");
  const fakeHome = join(root, "home");
  const workDir = join(root, "work");
  for (const dir of [configDir, fakeHome, workDir]) await mkdir(dir, { recursive: true });
  await writeFile(
    join(configDir, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "FICT-ACCESS-a-1",
        refreshToken: "FICT-REFRESH-a-1",
        expiresAt: 4102444800000,
        scopes: ["user:inference", "user:profile"],
        subscriptionType: "pro",
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      oauthAccount: {
        accountUuid: "0000aaaa-0000-4000-8000-a00000000000",
        emailAddress: "fictitious@example.invalid",
        organizationUuid: "0000bbbb-0000-4000-8000-a00000000000",
        organizationName: "Fictitious Org",
        organizationType: "claude_team",
        displayName: "Fictitious",
      },
    }),
  );
  const seen: string[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers = request.headers;
      const auth = String(headers.authorization ?? "");
      const scheme = auth === "" ? "(absent)" : auth.split(" ")[0];
      const tag = /FICT-ACCESS-([a-z])-/.exec(auth)?.[1] ?? (auth === "" ? "-" : "?");
      const body = Buffer.concat(chunks).toString("utf8");
      let bodyInfo = "";
      try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        const tools = Array.isArray(parsed.tools) ? (parsed.tools as Array<Record<string, unknown>>) : [];
        const deferred = tools.filter((tool) => tool.defer_loading === true).length;
        bodyInfo = ` model=${String(parsed.model)} stream=${String(parsed.stream)} tools=${tools.length} deferred=${deferred} toolNames=[${tools.map((tool) => String(tool.name)).join(",")}] bodyKeys=[${Object.keys(parsed).sort().join(",")}] bytes=${body.length}`;
      } catch {
        bodyInfo = body === "" ? "" : " (body is not JSON)";
      }
      seen.push(
        `${request.method} ${request.url} auth=${scheme}/token:${tag} x-api-key=${headers["x-api-key"] === undefined ? "absent" : "present"} beta=[${String(headers["anthropic-beta"] ?? "")}] anthropic-version=${String(headers["anthropic-version"] ?? "")} x-app=${String(headers["x-app"] ?? "")} accept-encoding=${String(headers["accept-encoding"] ?? "")}${bodyInfo}\n    names: ${Object.keys(headers).sort().join(",")}`,
      );
      if (request.method === "POST" && (request.url ?? "").split("?")[0] === "/v1/messages") {
        if (body.includes('"stream":true')) {
          sse(response);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            id: "m",
            type: "message",
            role: "assistant",
            model: "claude-probe",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
        );
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  // Real network forbidden: any HTTPS the client tries to send out lands on this "proxy", which only notes the destination and refuses.
  const blockedHosts: string[] = [];
  const proxy = createServer();
  proxy.on("connect", (request, socket) => {
    blockedHosts.push(String(request.url));
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const proxyPort = (proxy.address() as AddressInfo).port;
  const extra = JSON.parse(process.env.PROBE_EXTRA_ENV ?? "{}") as Record<string, string>;
  const child = spawn(
    labClaudeBinary(process.env),
    ["-p", "--output-format", "json", "--dangerously-skip-permissions", "say ok"],
    {
      cwd: workDir,
      env: {
        PATH: process.env.PATH,
        HOME: fakeHome,
        CLAUDE_CONFIG_DIR: configDir,
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
        DISABLE_AUTOUPDATER: "1",
        HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: "127.0.0.1,localhost",
        ...extra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  const done = new Promise<void>((resolve) => child.on("close", () => resolve()));
  await Promise.race([done, sleep(TURN_TIMEOUT_MS)]);
  child.kill("SIGTERM");
  console.log(`binary: ${labClaudeBinary(process.env)}`);
  console.log(`extra: ${JSON.stringify(Object.keys(extra))}`);
  console.log(`requests (${seen.length}):`);
  for (const line of seen) console.log(`  ${line}`);
  console.log(`external destinations refused: ${[...new Set(blockedHosts)].join(", ") || "none"}`);
  console.log(`stdout (200 chars): ${stdout.slice(0, 200)}`);
  server.close();
  proxy.close();
  await rm(root, { recursive: true, force: true });
}

await main();
