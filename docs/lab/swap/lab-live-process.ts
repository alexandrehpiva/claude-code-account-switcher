/**
 * Laboratório 2: processo `claude` VIVO relendo a credencial depois da troca do slot fictício.
 *
 * Uso: pnpm tsx docs/lab/swap/lab-live-process.ts
 * Binário sob teste: variável CCA_LAB_CLAUDE_BIN (padrão: o `claude` do PATH). O vigia (`cca guard check`) usa isto.
 * Veredito: a linha final "TROCA VISTA PELO PROCESSO VIVO: true|false" e o código de saída.
 *
 * Sem rede real: o `claude` aponta (ANTHROPIC_BASE_URL) para um servidor local em 127.0.0.1 que só registra QUAL
 * conta fictícia (por rótulo, nunca o token) apareceu no cabeçalho Authorization e responde com uma mensagem
 * mínima. CLAUDE_CONFIG_DIR e HOME são pastas temporárias; credenciais fictícias em `.credentials.json`.
 * Nada toca ~/.claude, ~/.claude.json, ~/.claude-accounts, ~/.claude-accounts nem o Keychain.
 *
 * Roteiro: sobe um processo vivo (stream-json), manda a mensagem 1 (conta A), troca o slot para B, manda a
 * mensagem 2 logo em seguida e outra depois de passar o TTL de 30 s, e registra qual conta o servidor viu em
 * cada requisição, além de se o mesmo `.jsonl` de sessão continuou crescendo.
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
      accessToken: `FICT-ACESSO-${tag}-1`,
      refreshToken: `FICT-RENOVACAO-${tag}-1`,
      expiresAt: 4102444800000,
      scopes: ["user:inference"],
      subscriptionType: plan,
    },
  });
}

function oauthAccount(tag: string, org: string): Record<string, unknown> {
  return {
    accountUuid: `0000aaaa-0000-4000-8000-${tag.padEnd(12, "0")}`,
    emailAddress: `ficticio-${tag}@example.invalid`,
    organizationUuid: `0000bbbb-0000-4000-8000-${tag.padEnd(12, "0")}`,
    organizationName: org,
    organizationType: "claude_team",
    displayName: `Ficticio ${tag}`,
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cca-lab-live-"));
  const configDir = join(root, "slot");
  const fakeHome = join(root, "home");
  const workDir = join(root, "trabalho");
  for (const dir of [configDir, fakeHome, workDir]) {
    await mkdir(dir, { recursive: true });
  }
  const seen: Array<{ at: number; method: string; path: string; account: string }> = [];
  const started = Date.now();
  const server = createServer((request, response) => {
    const header = String(request.headers.authorization ?? "");
    const apiKey = String(request.headers["x-api-key"] ?? "");
    const presented = header.length > 0 ? header : apiKey;
    let account = "sem-credencial";
    for (const tag of ["a", "b"]) {
      if (presented.includes(`FICT-ACESSO-${tag}-`)) {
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
      keychainAccount: "usuario-lab",
      clock: systemClock,
      slotClaudeJson: join(configDir, ".claude.json"),
      recentWriteWindowMs: 0,
    });
    await writeFile(join(configDir, ".credentials.json"), credential("a", "pro"), { mode: 0o600 });
    await writeFile(
      join(configDir, ".claude.json"),
      `${JSON.stringify({ oauthAccount: oauthAccount("a", "Org Ficticia A"), hasCompletedOnboarding: true }, null, 2)}\n`,
    );
    await swapper.vault.import("a", { kind: "slot" }, null);
    const folderB = join(root, "pasta-b");
    await mkdir(folderB, { recursive: true });
    await writeFile(join(folderB, ".credentials.json"), credential("b", "max"));
    await writeFile(
      join(folderB, ".claude.json"),
      JSON.stringify({ oauthAccount: oauthAccount("b", "Org Ficticia B") }),
    );
    // Laboratório: a pasta fictícia some no fim, então um dono compartilhado é aceito de propósito.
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
        `${JSON.stringify({ type: "user", message: { role: "user", content: `mensagem ${label}` } })}\n`,
      );
      const deadline = Date.now() + TURN_TIMEOUT_MS;
      while (results < expectedResults && Date.now() < deadline) {
        await sleep(250);
      }
      console.log(`turno ${label}: resultados vistos=${results}/${expectedResults}`);
    };

    await sendTurn("1 (antes da troca)", 1);
    const beforeSwap = seen.length;
    const report = await swapper.swap("b");
    console.log(`troca A->B: ${report.outcome}`);
    await sendTurn("2 (logo depois da troca)", 2);
    await sleep(TTL_WAIT_MS);
    await sendTurn("3 (depois de 35 s)", 3);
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

    console.log("requisições vistas pelo servidor local (segundo, método, caminho, conta):");
    for (const entry of seen) {
      console.log(`  t+${entry.at}s ${entry.method} ${entry.path} conta=${entry.account}`);
    }
    const sessions = await collectJsonl(join(configDir, "projects"));
    console.log(`arquivos .jsonl de sessão: ${sessions.length}`);
    for (const session of sessions) {
      console.log(`  ${session.name}: ${session.lines} linhas`);
    }
    console.log(
      `stderr do claude (primeiros 400 caracteres): ${stderr.slice(0, 400).replaceAll(root, "<lab>")}`,
    );
    console.log(`stdout do claude: ${stdout.length} caracteres`);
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
