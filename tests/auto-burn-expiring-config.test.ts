import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  AutoConfigStore,
  BURN_EXPIRING_ENV,
  burnExpiringFromEnv,
  defaultAutoConfig,
  withEnvOverrides,
} from "../src/auto/auto-config.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import type { Notifier } from "../src/notify/notifier.js";
import { NotifyChannel } from "../src/notify/notifier.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_PATH,
} from "./auto-unattended-support.js";
import { ForbiddenRunner } from "./integration-support.js";
import { type Lab, MutableClock } from "./swap-helpers.js";

const SESSION = "00000000-0000-4000-8000-000000000003";

const readConfig = async (lab: Lab) => JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8"));
const envOf = (lab: Lab, extra: Record<string, string> = {}) => ({
  CCA_HOME: lab.paths.home,
  CCA_USER_HOME: lab.paths.userHome,
  CCA_KEYCHAIN_BACKEND: "file",
  ...extra,
});

describe("burnExpiring in auto.json", () => {
  it("given an auto.json written before the option existed, when it loads, then burnExpiring is on", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const file = await readConfig(lab);
    delete file.burnExpiring;
    await writeFile(lab.paths.autoConfigFile, JSON.stringify(file));

    // When
    const loaded = await new AutoConfigStore(lab.paths.autoConfigFile).load();

    // Then
    expect(loaded?.burnExpiring).toBe(true);
  });

  it("given the options of enable, when --no-burn-expiring then --burn-expiring then neither are given, then the setting follows and is kept", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();

    // When / Then
    await enable(lab, commands, ["--no-burn-expiring"]);
    expect((await readConfig(lab)).burnExpiring).toBe(false);
    await enable(lab, commands);
    expect((await readConfig(lab)).burnExpiring).toBe(false);
    await enable(lab, commands, ["--burn-expiring"]);
    expect((await readConfig(lab)).burnExpiring).toBe(true);
  });

  it("given a configured auto-swap, when config is run with --no-burn-expiring, then only that setting changes and the authorization stays", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands, ["--authorized-by", "someone"]);
    const before = await readConfig(lab);

    // When
    const run = await runCca(lab, commands, ["config", "--no-burn-expiring"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(await readConfig(lab)).toEqual({ ...before, burnExpiring: false });
    expect(run.out.join("\n")).toContain("Burn expiring: off");
  });

  it("given no auto.json, when config --no-burn-expiring is run, then it writes the setting and keeps the default: on, authorized by default", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);

    // When
    const run = await runCca(lab, new FakeCommands(), ["config", "--no-burn-expiring"]);

    // Then
    const file = await readConfig(lab);
    expect(run.exitCode).toBe(0);
    expect(file).toMatchObject({
      burnExpiring: false,
      enabled: true,
      unattended: true,
      authorizedBy: "default",
    });
  });

  it("given the default config, when it is shown in text and JSON, then the option is there and on", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);

    // When
    const text = await runCca(lab, commands, ["config"]);
    const json = await runCca(lab, commands, ["config", "--json"]);

    // Then
    expect(text.out.join("\n")).toContain("Burn expiring: on");
    expect(JSON.parse(json.out.join("\n")).burnExpiring).toBe(true);
  });
});

describe("CCA_AUTO_BURN_EXPIRING", () => {
  it.each([
    ["0", false],
    ["1", true],
    ["false", false],
    ["TRUE", true],
    ["off", false],
    ["on", true],
    ["maybe", null],
    ["", null],
  ])("given %j, when read, then it asks for %s", (value, expected) => {
    // When / Then
    expect(burnExpiringFromEnv({ [BURN_EXPIRING_ENV]: value })).toBe(expected);
  });

  it("given the variable unset, when applied, then the file value stands; set, it wins both ways", () => {
    // Given
    const on = defaultAutoConfig();

    // When / Then
    expect(withEnvOverrides(on, {})).toBe(on);
    expect(withEnvOverrides(on, { [BURN_EXPIRING_ENV]: "0" }).burnExpiring).toBe(false);
    expect(withEnvOverrides({ ...on, burnExpiring: false }, { [BURN_EXPIRING_ENV]: "1" }).burnExpiring).toBe(
      true,
    );
  });

  it("given the variable set to 0 and the file on, when config is shown, then it says off and why, and the file is untouched", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const before = await readFile(lab.paths.autoConfigFile, "utf8");

    // When
    const run = await runCca(lab, commands, ["config"], { env: envOf(lab, { [BURN_EXPIRING_ENV]: "0" }) });

    // Then
    expect(run.out.join("\n")).toContain("Burn expiring: off (CCA_AUTO_BURN_EXPIRING=0 overrides the file");
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
  });

  it("given the variable set to 0, when enable runs, then the file is not rewritten with the overridden value", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);

    // When
    await runCca(lab, commands, ["enable", "--authorized-by", "test"], {
      env: envOf(lab, { [BURN_EXPIRING_ENV]: "0" }),
    });

    // Then
    expect((await readConfig(lab)).burnExpiring).toBe(true);
  });
});

describe("a run with burn on and off", () => {
  /** a (personal) is active: week at 88% resetting in 11 h, 5 h at `five`; b and c are calm work accounts. */
  async function labWithExpiringWeek(five: number, extra: string[] = []) {
    const lab = await setup([
      { id: "a", cls: "personal", label: "Personal" },
      { id: "b", cls: "work", label: "Work B" },
      { id: "c", cls: "work", label: "Work C" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands, extra);
    const file = await readConfig(lab);
    await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...file, alarmSessionId: SESSION }));
    const weekReset = Math.floor((lab.clock.now().getTime() + 11 * 3_600_000) / 1000);
    const fiveReset = Math.floor((lab.clock.now().getTime() + 3 * 3_600_000) / 1000);
    await seedUsage(lab, "a", five, 88, fiveReset, weekReset);
    await seedUsage(lab, "b", 20, 20);
    await seedUsage(lab, "c", 30, 20);
    return { lab, commands };
  }

  it("given the week at 88% resetting in 11 h and the 5 h window at 99%, when it runs, then it stays on the account and nothing asks anyone", async () => {
    // Given
    const { lab, commands } = await labWithExpiringWeek(99);

    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    const decisions = (await readEvents(lab)).filter((event) => event.type === "auto.decision");
    expect(decisions.map((event) => event.reason)).toContain("burn-expiring");
    expect(
      commands.calls.filter((call) => call.command === WA_PATH && call.args.includes("question")),
    ).toEqual([]);
  });

  it("given the same state with the option off, when it runs, then it leaves as before", async () => {
    // Given
    const { lab, commands } = await labWithExpiringWeek(99, ["--no-burn-expiring"]);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).not.toBe("a");
  });

  it("given burn on and the account blocked, when it runs, then the swap is told as information, never as a question", async () => {
    // Given
    const { lab, commands } = await labWithExpiringWeek(100);

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).not.toBe("a");
    expect(commands.messages.some((text) => text.startsWith("Swapped the Claude Code account"))).toBe(true);
    const notify = commands.calls.filter((call) => call.command === WA_PATH && call.args[0] === "notify");
    expect(notify.every((call) => !call.args.includes("question"))).toBe(true);
  });

  it("given CCA_AUTO_BURN_EXPIRING=0 and the option on in the file, when it runs, then the run leaves as if it were off", async () => {
    // Given
    const { lab, commands } = await labWithExpiringWeek(99);

    // When
    await runCca(lab, commands, UNATTENDED, { env: envOf(lab, { [BURN_EXPIRING_ENV]: "0" }) });

    // Then
    expect(await activeId(lab)).not.toBe("a");
  });

  it("given the burn-expiring scenario, when the variable is set to 0, then the simulation uses the override", async () => {
    // Given
    const { lab, commands } = await labWithExpiringWeek(99);

    // When
    const off = await runCca(lab, commands, ["simulate", "--scenario", "burn-expiring", "--json"], {
      env: envOf(lab, { [BURN_EXPIRING_ENV]: "0" }),
    });
    const on = await runCca(lab, commands, ["simulate", "--scenario", "burn-expiring", "--json"]);

    // Then
    expect(JSON.stringify(JSON.parse(on.out.join("\n")))).toContain('"reason":"burn-expiring"');
    expect(JSON.stringify(JSON.parse(off.out.join("\n")))).not.toContain('"reason":"burn-expiring"');
  });
});

class RecordingNotifier implements Notifier {
  readonly messages: string[] = [];
  async send(text: string): Promise<NotifyChannel> {
    this.messages.push(text);
    return NotifyChannel.WhatsApp;
  }
}

async function settingTool(lab: Lab, env: Record<string, string> = {}) {
  const notifier = new RecordingNotifier();
  const tools = createCcaTools({
    paths: lab.paths,
    swapper: lab.swapper({ recentWriteWindowMs: 0 }),
    clock: new MutableClock(new Date("2026-12-07T12:00:00.000Z")),
    meterRunner: new ForbiddenRunner(),
    claudeCommand: "claude",
    timeZone: "UTC",
    configStore: new AutoConfigStore(lab.paths.autoConfigFile),
    notifier,
    env,
  });
  const tool = tools.find((candidate) => candidate.name === "cca_setting");
  if (tool === undefined) throw new Error("cca_setting is not offered");
  return { tool, notifier };
}

describe("the cca_setting tool of the MCP server", () => {
  it("given no value, when it is called, then it reads the setting and changes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const { tool } = await settingTool(lab);

    // When
    const result = await tool.run({ setting: "burnExpiring" });

    // Then
    expect(JSON.parse(result.text)).toMatchObject({ setting: "burnExpiring", value: true, effective: true });
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toThrow();
  });

  it("given a value and a requester, when it is called, then it writes the setting, records the event and tells the owner, leaving the authorization alone", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands, ["--authorized-by", "someone"]);
    const before = await readConfig(lab);
    const { tool, notifier } = await settingTool(lab);

    // When
    const result = await tool.run({
      setting: "burnExpiring",
      value: false,
      requestedBy: "tech-lead session",
    });

    // Then
    expect(result.isError).toBeUndefined();
    expect(await readConfig(lab)).toEqual({ ...before, burnExpiring: false });
    const event = (await readEvents(lab)).find((candidate) => candidate.type === "config.change");
    expect(event).toMatchObject({ action: "set", reason: "burnExpiring=false", unattended: false });
    expect(String(event?.message)).toContain("tech-lead session");
    expect(notifier.messages).toHaveLength(1);
    expect(notifier.messages[0]).toContain("tech-lead session");
  });

  it("given a value without a requester, when it is called, then it refuses and writes nothing", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const { tool } = await settingTool(lab);

    // When
    const result = await tool.run({ setting: "burnExpiring", value: false });

    // Then
    expect(result.isError).toBe(true);
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toThrow();
  });

  it("given a setting that is not on the list, when it is called, then it refuses (the tool changes only this kind of setting)", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const { tool } = await settingTool(lab);

    // When
    const results = await Promise.all(
      ["thresholdPercent", "enabled", "unattended", "notify", "alarmSessionId", "ceilingPercent"].map(
        (setting) => tool.run({ setting, value: false, requestedBy: "agent" }),
      ),
    );

    // Then
    expect(results.every((result) => result.isError === true)).toBe(true);
    await expect(readFile(lab.paths.autoConfigFile, "utf8")).rejects.toThrow();
  });

  it("given a value that is not a boolean, when it is called, then it refuses", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const { tool } = await settingTool(lab);

    // When
    const result = await tool.run({ setting: "burnExpiring", value: "no", requestedBy: "agent" });

    // Then
    expect(result.isError).toBe(true);
  });

  it("given the environment variable overrides it, when it is read or set, then the answer says the file value is not the effective one", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const { tool } = await settingTool(lab, { [BURN_EXPIRING_ENV]: "0" });

    // When
    const read = await tool.run({ setting: "burnExpiring" });
    const set = await tool.run({ setting: "burnExpiring", value: true, requestedBy: "agent" });

    // Then
    expect(JSON.parse(read.text)).toMatchObject({
      value: true,
      effective: false,
      overriddenBy: BURN_EXPIRING_ENV,
    });
    expect(JSON.parse(set.text)).toMatchObject({
      value: true,
      effective: false,
      overriddenBy: BURN_EXPIRING_ENV,
    });
  });
});
