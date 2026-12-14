import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import { McpServer } from "../src/mcp/server.js";
import type { Notifier } from "../src/notify/notifier.js";
import { NotifyChannel } from "../src/notify/notifier.js";
import { activeId, seedUsage, setup, WORK_A_B_PERSONAL_C } from "./auto-unattended-support.js";
import { ForbiddenRunner } from "./integration-support.js";
import type { Lab } from "./swap-helpers.js";

class RecordingNotifier implements Notifier {
  readonly messages: string[] = [];
  async send(text: string): Promise<NotifyChannel> {
    this.messages.push(text);
    return NotifyChannel.WhatsApp;
  }
}

async function toolsOf(lab: Lab) {
  const notifier = new RecordingNotifier();
  const tools = createCcaTools({
    paths: lab.paths,
    swapper: lab.swapper({ recentWriteWindowMs: 0 }),
    clock: lab.clock,
    meterRunner: new ForbiddenRunner(),
    claudeCommand: "claude",
    timeZone: "UTC",
    configStore: new AutoConfigStore(lab.paths.autoConfigFile),
    notifier,
    sleep: async () => undefined,
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const result = await tool.run(args);
    return { ...result, json: result.text.startsWith("{") ? JSON.parse(result.text) : null };
  };
  return { call, notifier, tools };
}

describe("mcp: status and recommendation", () => {
  it("given a measured account with headroom and one whose week is unknown, when asking for the status, then only the first is eligible", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 5, 10);
    await seedUsage(lab, "c", 0, null);
    const { call } = await toolsOf(lab);

    // When
    const status = await call("cca_status");
    const recommendation = await call("cca_recommend");

    // Then
    const byId = Object.fromEntries(status.json.accounts.map((entry: { id: string }) => [entry.id, entry]));
    expect(byId.a).toMatchObject({ active: true, measured: true, headroomPercent: 5 });
    expect(byId.b).toMatchObject({ measured: true, headroomPercent: 90, ineligibleReason: null });
    expect(byId.c.ineligibleReason).toBe("the 5 h or the weekly usage was not measured");
    expect(recommendation.json).toMatchObject({ activeAccountId: "a", recommended: "b" });
  });

  it("given a candidate whose usage cannot be measured at all (expired login), when asking for the status, then it is not eligible", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    const { call } = await toolsOf(lab);

    // When
    const status = await call("cca_status");

    // Then
    const b = status.json.accounts.find((entry: { id: string }) => entry.id === "b");
    expect(b).toMatchObject({ measured: false, loginValid: false });
    expect(b.ineligibleReason).toContain("login expired");
  });
});

describe("mcp: swap and undo", () => {
  it("given an eligible account, when an agent swaps, then the slot changes, the journal says who asked and the owner is told", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 5, 10);
    const { call, notifier } = await toolsOf(lab);

    // When
    const result = await call("cca_swap", { to: "b", requestedBy: "tech-lead session" });

    // Then
    expect(result.isError).toBeUndefined();
    expect(result.json.outcome).toBe("committed");
    expect(await activeId(lab)).toBe("b");
    const journal = JSON.parse(
      await readFile(`${lab.paths.home}/journal/${result.json.journalId}.json`, "utf8"),
    );
    expect(journal.requestedBy).toBe("tech-lead session");
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain("tech-lead session");
    expect(notifier.messages[0]).toContain("5%");
  });

  it("given no destination, when an agent swaps without naming one, then the recommended account is used", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 30, 30);
    await seedUsage(lab, "c", 5, 5);
    const { call } = await toolsOf(lab);

    // When
    await call("cca_swap", { requestedBy: "agent" });

    // Then
    expect(await activeId(lab)).toBe("c");
  });

  it("given an account at 100% in the week and one unmeasured, when an agent asks for them, then both are refused and nothing changes", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 0, 100);
    const { call, notifier } = await toolsOf(lab);

    // When
    const exhausted = await call("cca_swap", { to: "b", requestedBy: "agent" });
    const unmeasured = await call("cca_swap", { to: "c", requestedBy: "agent" });
    const unknown = await call("cca_swap", { to: "zz", requestedBy: "agent" });

    // Then
    expect(exhausted).toMatchObject({ isError: true });
    expect(exhausted.text).toContain("blocked by a usage limit");
    expect(unmeasured.isError).toBe(true);
    expect(unknown.isError).toBe(true);
    expect(await activeId(lab)).toBe("a");
    expect(notifier.messages).toEqual([]);
  });

  it("given the account that is already active, when an agent swaps to it, then nothing changes and the owner is not bothered", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 10, 10);
    const { call, notifier } = await toolsOf(lab);

    // When
    const result = await call("cca_swap", { to: "a", requestedBy: "agent" });

    // Then
    expect(result.isError).toBeUndefined();
    expect(result.json.outcome).toBe("noop");
    expect(notifier.messages).toEqual([]);
    expect(await activeId(lab)).toBe("a");
  });

  it("given a dry run, when an agent asks, then it gets the plan and nothing changes", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 5, 10);
    const { call } = await toolsOf(lab);

    // When
    const result = await call("cca_swap", { to: "b", requestedBy: "agent", dryRun: true });

    // Then
    expect(result.json.dryRun).toBe(true);
    expect(result.json.plan.length).toBeGreaterThan(0);
    expect(await activeId(lab)).toBe("a");
  });

  it("given a swap that happened, when an agent undoes it, then the previous account is back and the owner is told", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 5, 10);
    const { call, notifier } = await toolsOf(lab);
    await call("cca_swap", { to: "b", requestedBy: "agent" });

    // When
    const result = await call("cca_undo", { requestedBy: "agent" });

    // Then
    expect(result.json.outcome).toBe("committed");
    expect(await activeId(lab)).toBe("a");
    expect(notifier.messages).toHaveLength(2);
    expect(notifier.messages[1]).toContain("undone");
  });

  it("given a request without a name, when an agent swaps, then it is refused", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const { call } = await toolsOf(lab);

    // When
    const result = await call("cca_swap", { to: "b" });

    // Then
    expect(result.isError).toBe(true);
    expect(await activeId(lab)).toBe("a");
  });

  it("given three swaps asked through the server in a few minutes, when a fourth comes, then it is refused", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const { call } = await toolsOf(lab);
    const flip = async (from: string, to: string) => {
      await seedUsage(lab, from, 95, 40);
      await seedUsage(lab, to, 5, 10);
      return call("cca_swap", { to, requestedBy: "agent" });
    };

    // When
    await flip("a", "b");
    await flip("b", "a");
    await flip("a", "b");
    const fourth = await flip("b", "a");

    // Then
    expect(fourth.isError).toBe(true);
    expect(fourth.text).toContain("Ask the owner");
    expect(await activeId(lab)).toBe("b");
  });
});

describe("mcp: protocol", () => {
  it("given the initialize, list and call requests, when the server handles them, then it answers each in JSON-RPC", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 10, 10);
    const { tools } = await toolsOf(lab);
    const lines: string[] = [];
    const server = new McpServer(tools, "9.9.9", (line) => lines.push(line));

    // When
    await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    await server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }));
    await server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "cca_status", arguments: {} },
      }),
    );
    await server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "nope" }));
    await server.handleLine("not json");

    // Then
    const answers = lines.map((line) => JSON.parse(line));
    expect(answers).toHaveLength(5);
    expect(answers[0].result.serverInfo).toEqual({ name: "cca", version: "9.9.9" });
    expect(answers[1].result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "cca_status",
      "cca_recommend",
      "cca_swap",
      "cca_undo",
      "cca_setting",
    ]);
    expect(JSON.parse(answers[2].result.content[0].text).activeAccountId).toBe("a");
    expect(answers[3].error.code).toBe(-32601);
    expect(answers[4].error.code).toBe(-32700);
  });
});
