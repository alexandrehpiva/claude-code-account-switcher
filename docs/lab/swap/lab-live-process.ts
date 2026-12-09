/**
 * Lab 2: a LIVE `claude` process re-reading the credential after the fictional slot is swapped.
 *
 * Usage: pnpm tsx docs/lab/swap/lab-live-process.ts
 * Binary under test: environment variable CCA_LAB_CLAUDE_BIN (default: `claude` on the PATH). The guard (`cca guard check`) uses it.
 * Verdict: the final line "SWAP SEEN BY LIVE PROCESS: true|false" and the exit code.
 *
 * No real network: `claude` points (ANTHROPIC_BASE_URL) to a local server on 127.0.0.1 that only records WHICH
 * fictional account (by label, never the token) showed up in the Authorization header and answers with a
 * minimal message. CLAUDE_CONFIG_DIR and HOME are temporary folders; fictional credentials in `.credentials.json`.
 * Nothing touches ~/.claude, ~/.claude.json, ~/.claude-accounts or the Keychain.
 *
 * Script: starts a live process (stream-json), sends message 1 (account A), swaps the slot to B, sends
 * message 2 right after and another one after the 30 s TTL has passed, and records which account the server saw
 * on each request, plus whether the same session `.jsonl` kept growing.
 */
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths } from "../../../src/core/paths.js";
import { systemClock } from "../../../src/core/types.js";
import { LAB_LIVE_VERDICT_PREFIX, labClaudeBinary } from "../../../src/guard/lab-contract.js";
import { FileKeychain } from "../../../src/keychain/file-keychain.js";
import { SLOT_SERVICE } from "../../../src/swap/constants.js";
import { HotSwapper } from "../../../src/swap/swapper.js";
import { DotCredentialsKeychain } from "./dot-credentials-keychain.js";

const TTL_WAIT_MS = 35_000;
const TURN_TIMEOUT_MS = 90_000;

function credential(tag: string, plan: string): string {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: `FICT-ACCESS-${tag}-1`,
      refreshToken: `FICT-REFRESH-${tag}-1`,
      expiresAt: 4102444800000,
      scopes: ["user:inference"],
      subscriptionType: plan,
    },
  });
}

function oauthAccount(tag: string, org: string): Record<string, unknown> {
  return {
    accountUuid: `0000aaaa-0000-4000-8000-${tag.padEnd(12, "0")}`,
    emailAddress: `fictional-${tag}@example.invalid`,
    organizationUuid: `0000bbbb-0000-4000-8000-${tag.padEnd(12, "0")}`,
    organizationName: org,
    organizationType: "claude_team",
    displayName: `Fictional ${tag}`,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-live-"));
  const configDir = join(root, "slot");
  const fakeHome = join(root, "home");
  const workDir = join(root, "work");
  for (const dir of [configDir, fakeHome, workDir]) {
    await mkdir(dir, { recursive: true });
  }
  const seen: Array<{ at: number; method: string; path: string; account: string }> = [];
  const started = Date.now();
  const server = createServer((request, response) => {
    const header = String(request.headers.authorization ?? "");
    const apiKey = String(request.headers["x-api-key"] ?? "");
    const presented = header.length > 0 ? header : apiKey;
    let account = "no-credential";
    for (const tag of ["a", "b"]) {
      if (presented.includes(`FICT-ACCESS-${tag}-`)) {
        account = tag;
      }
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0] ?? "";
      seen.push({
        at: Math.round((Date.now() - started) / 1000),
        method: request.method ?? "",
        path,
        account,
      });
      if (path.endsWith("/v1/messages") && request.method === "POST") {
        const body = Buffer.concat(chunks).toString("utf8");
        const streaming = body.includes('"stream":true');
        const message = {
          id: "msg_lab",
          type: "message",
          role: "assistant",
          model: "claude-lab",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
        if (!streaming) {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify(message));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const send = (event: string, data: unknown): void => {
          response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send("message_start", {
          type: "message_start",
          message: { ...message, content: [], stop_reason: null },
        });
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
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  try {
    const paths = resolvePaths({
      CCA_HOME: join(root, "cca"),
      CCA_USER_HOME: fakeHome,
      CCA_KEYCHAIN_BACKEND: "file",
    });
    const keychain = new DotCredentialsKeychain(
      configDir,
      SLOT_SERVICE,
      new FileKeychain(paths.labKeychainDir),
    );
    const swapper = new HotSwapper({
      paths,
      keychain,
      keychainAccount: "lab-user",
      clock: systemClock,
      slotClaudeJson: join(configDir, ".claude.json"),
      recentWriteWindowMs: 0,
    });
    await writeFile(join(configDir, ".credentials.json"), credential("a", "pro"), { mode: 0o600 });
    await writeFile(
      join(configDir, ".claude.json"),
      `${JSON.stringify({ oauthAccount: oauthAccount("a", "Fictional Org A"), hasCompletedOnboarding: true }, null, 2)}\n`,
    );
    await swapper.vault.import("a", { kind: "slot" }, null);
    const folderB = join(root, "folder-b");
    await mkdir(folderB, { recursive: true });
    await writeFile(join(folderB, ".credentials.json"), credential("b", "max"));
    await writeFile(
      join(folderB, ".claude.json"),
      JSON.stringify({ oauthAccount: oauthAccount("b", "Fictional Org B") }),
    );
    // Lab: the fictional folder disappears at the end, so a shared owner is accepted on purpose.
    await swapper.vault.import("b", { kind: "folder", path: folderB }, null, { allowSharedOwner: true });

    const child = spawn(
      labClaudeBinary(process.env),
      [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--dangerously-skip-permissions",
      ],
      {
        cwd: workDir,
        env: {
          PATH: process.env.PATH,
          HOME: fakeHome,
          CLAUDE_CONFIG_DIR: configDir,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          DISABLE_AUTOUPDATER: "1",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    let results = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stdout += text;
      results += text.split("\n").filter((line) => line.includes('"type":"result"')).length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const sendTurn = async (label: string, expectedResults: number): Promise<void> => {
      child.stdin.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: `message ${label}` } })}\n`,
      );
      const deadline = Date.now() + TURN_TIMEOUT_MS;
      while (results < expectedResults && Date.now() < deadline) {
        await sleep(250);
      }
      console.log(`turn ${label}: results seen=${results}/${expectedResults}`);
    };

    await sendTurn("1 (before the swap)", 1);
    const beforeSwap = seen.length;
    const report = await swapper.swap("b");
    console.log(`swap A->B: ${report.outcome}`);
    await sendTurn("2 (right after the swap)", 2);
    await sleep(TTL_WAIT_MS);
    await sendTurn("3 (after 35 s)", 3);
    child.stdin.end();
    await sleep(1_000);
    child.kill("SIGTERM");
    const isMessage = (entry: (typeof seen)[number]): boolean =>
      entry.method === "POST" && entry.path.endsWith("/v1/messages");
    const messagesBefore = seen.slice(0, beforeSwap).filter(isMessage);
    const messagesAfter = seen.slice(beforeSwap).filter(isMessage);
    const liveSwapSeen =
      report.outcome === "committed" &&
      results >= 3 &&
      messagesBefore.length > 0 &&
      messagesBefore.every((entry) => entry.account === "a") &&
      messagesAfter.length > 0 &&
      messagesAfter.every((entry) => entry.account === "b");

    console.log("requests seen by the local server (second, method, path, account):");
    for (const entry of seen) {
      console.log(`  t+${entry.at}s ${entry.method} ${entry.path} account=${entry.account}`);
    }
    const sessions = await collectJsonl(join(configDir, "projects"));
    console.log(`session .jsonl files: ${sessions.length}`);
    for (const session of sessions) {
      console.log(`  ${session.name}: ${session.lines} lines`);
    }
    console.log(`claude stderr (first 400 characters): ${stderr.slice(0, 400).replaceAll(root, "<lab>")}`);
    console.log(`claude stdout: ${stdout.length} characters`);
    console.log(`${LAB_LIVE_VERDICT_PREFIX}${liveSwapSeen}`);
    process.exitCode = liveSwapSeen ? 0 : 1;
  } finally {
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function collectJsonl(directory: string): Promise<Array<{ name: string; lines: number }>> {
  const found: Array<{ name: string; lines: number }> = [];
  async function walk(current: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(current, name);
      if ((await stat(full)).isDirectory()) {
        await walk(full);
      } else if (name.endsWith(".jsonl")) {
        found.push({
          name,
          lines: (await readFile(full, "utf8")).split("\n").filter((line) => line.length > 0).length,
        });
      }
    }
  }
  await walk(directory);
  return found;
}

await main();
