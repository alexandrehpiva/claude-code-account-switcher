import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMcpCommands } from "../src/cli/mcp-commands.js";
import type { McpServer } from "../src/mcp/server.js";
import { GUI_ENV, osDeps } from "./notify-os-support.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cca-mcp-cmd-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Runs `cca mcp` in a temporary home and returns the tool names the served server lists. */
async function servedTools(os: ReturnType<typeof osDeps>["deps"] | null): Promise<string[]> {
  const lines: string[] = [];
  const program = new Command();
  let served: McpServer | undefined;
  registerMcpCommands(program, {
    env: { CCA_HOME: join(root, "state"), CCA_USER_HOME: root, CCA_KEYCHAIN_BACKEND: "file" },
    os,
    resolveExecutable: async () => null,
    serve: async (server) => {
      served = server;
    },
  });
  await program.parseAsync(["mcp"], { from: "user" });
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string) => {
    lines.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    await served?.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  } finally {
    process.stdout.write = write;
  }
  const reply = JSON.parse(lines.join("")) as { result: { tools: Array<{ name: string }> } };
  return reply.result.tools.map((tool) => tool.name);
}

const BASE_TOOLS = ["cca_status", "cca_recommend", "cca_swap", "cca_undo", "cca_setting"];

describe("cca mcp", () => {
  it("given no desktop channel, when the server starts, then it serves the account tools and the setting", async () => {
    // Given / When
    const names = await servedTools(null);
    // Then
    expect(names).toEqual(BASE_TOOLS);
  });

  it("given a desktop channel, when the server starts, then it also serves cca_ask_owner", async () => {
    // Given
    const { deps } = osDeps("linux", ["notify-send", "zenity"], GUI_ENV);
    // When
    const names = await servedTools(deps);
    // Then
    expect(names).toEqual([...BASE_TOOLS, "cca_ask_owner"]);
  });
});
