import { createInterface } from "node:readline";

/**
 * Minimal MCP server over stdio (newline-delimited JSON-RPC 2.0): `initialize`, `ping`, `tools/list` and
 * `tools/call`. It needs no dependency: the protocol surface cca uses is this small. Anything else gets a
 * JSON-RPC "method not found" (requests) or is ignored (notifications).
 */
const PROTOCOL_VERSION = "2025-06-18";
const SERVER_NAME = "cca";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the arguments. */
  readonly inputSchema: Readonly<Record<string, unknown>>;
  run(args: Readonly<Record<string, unknown>>): Promise<ToolResult>;
}

export interface ToolResult {
  readonly text: string;
  readonly isError?: boolean;
}

interface Request {
  readonly jsonrpc: "2.0";
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const PARSE_ERROR = -32700;

export class McpServer {
  constructor(
    private readonly tools: readonly ToolDefinition[],
    private readonly version: string,
    private readonly write: (line: string) => void,
  ) {}

  /** Handles one line; resolves when its answer (if any) was written. */
  async handleLine(line: string): Promise<void> {
    if (line.trim() === "") return;
    let message: Request;
    try {
      message = JSON.parse(line) as Request;
    } catch {
      this.reply({ jsonrpc: "2.0", id: null, error: { code: PARSE_ERROR, message: "parse error" } });
      return;
    }
    const isRequest = message.id !== undefined && message.id !== null;
    try {
      const result = await this.dispatch(message);
      if (isRequest) this.reply({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      if (!isRequest) return;
      const known = error instanceof RpcError ? error : new RpcError(INVALID_PARAMS, "the request failed");
      this.reply({ jsonrpc: "2.0", id: message.id, error: { code: known.code, message: known.message } });
    }
  }

  private async dispatch(message: Request): Promise<unknown> {
    switch (message.method) {
      case "initialize":
        return {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: this.version },
        };
      case "ping":
        return {};
      case "tools/list":
        return {
          tools: this.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
        };
      case "tools/call":
        return this.call(message.params ?? {});
      default:
        if (message.method.startsWith("notifications/")) return undefined;
        throw new RpcError(METHOD_NOT_FOUND, `method not found: ${message.method}`);
    }
  }

  private async call(params: Record<string, unknown>): Promise<unknown> {
    const tool = this.tools.find((candidate) => candidate.name === params.name);
    if (tool === undefined) throw new RpcError(INVALID_PARAMS, "unknown tool");
    const args = typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {};
    try {
      const result = await tool.run(args as Record<string, unknown>);
      return { content: [{ type: "text", text: result.text }], isError: result.isError === true };
    } catch {
      // Fixed text: an exception message can carry paths or process output.
      return {
        content: [{ type: "text", text: "the tool failed unexpectedly; nothing was changed" }],
        isError: true,
      };
    }
  }

  private reply(payload: unknown): void {
    this.write(JSON.stringify(payload));
  }
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** Serves on stdin/stdout until stdin closes. Requests are answered in order. */
export async function serveStdio(server: McpServer): Promise<void> {
  const lines = createInterface({ input: process.stdin });
  let queue: Promise<void> = Promise.resolve();
  for await (const line of lines) queue = queue.then(() => server.handleLine(line));
  await queue;
}
