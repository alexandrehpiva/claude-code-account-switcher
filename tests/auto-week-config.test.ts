import { readFile, writeFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { updateAutoModes } from "../src/auto/modes-store.js";
import { enable, FakeCommands, runCca, seedUsage, setup, UNATTENDED } from "./auto-unattended-support.js";
import type { Lab } from "./swap-helpers.js";

async function savedWindows(lab: Lab, windows: Record<string, unknown>): Promise<void> {
  const raw = JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")) as Record<string, unknown>;
  await writeFile(lab.paths.autoConfigFile, JSON.stringify({ ...raw, ...windows }), { mode: 0o600 });
}

async function labWith(windows: Record<string, unknown>) {
  const lab = await setup([
    { id: "a", cls: "work" },
    { id: "b", cls: "work" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await savedWindows(lab, windows);
  return { lab, commands };
}

const configJson = async (lab: Lab, commands: FakeCommands) =>
  JSON.parse((await runCca(lab, commands, ["config", "--json"])).out.join("\n")) as Record<string, unknown>;

describe("auto config shows the week switch and the windows", () => {
  it("given the defaults, when config runs, then the text says the switch is on and both windows are 15 h, with no warning", async () => {
    // Given
    const { lab, commands } = await labWith({});

    // When
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");

    // Then
    expect(text).toContain("Week about to expire: on (default on;");
    expect(text).toContain("week within 15 h (default 15)");
    expect(text).toContain("within 15 h (default 15) with at least");
    expect(text).not.toContain("Warning:");
  });

  it("given the switch off in auto-modes.json, when config runs, then text and JSON show it off", async () => {
    // Given
    const { lab, commands } = await labWith({});
    await updateAutoModes(lab.paths, (modes) => ({ ...modes, weekExpiryEnabled: false }));

    // When
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");
    const json = await configJson(lab, commands);

    // Then
    expect(text).toContain("Week about to expire: off");
    expect(text).toContain("no burn and no harvest");
    expect(json).toMatchObject({ weekExpiryEnabled: false, notices: [] });
  });

  it("given valid windows of 10 and 25, when config runs, then they are shown as they are", async () => {
    // Given
    const { lab, commands } = await labWith({ harvestWeekHours: 10, nearResetWeekHours: 25 });

    // When
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");

    // Then
    expect(text).toContain("week within 25 h (default 15)");
    expect(text).toContain("within 10 h (default 15) with at least");
  });
});

describe("W6: a window that is not allowed does not break the monitor", () => {
  it("given a 13 in harvestWeekHours, when the monitor runs, then it uses 15 (burns a week 14 h away), the file does not change, and config warns", async () => {
    // Given
    const { lab, commands } = await labWith({ harvestWeekHours: 13 });
    const inHours = (hours: number) => Math.round(lab.clock.now().getTime() / 1000 + hours * 3600);
    await seedUsage(lab, "a", 7, 88, inHours(3), inHours(14));
    await seedUsage(lab, "b", 20, 20, inHours(3), inHours(120));
    const before = await readFile(lab.paths.autoConfigFile, "utf8");

    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--json"]);
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");
    const json = await configJson(lab, commands);

    // Then
    expect(JSON.parse(run.out.at(-1) ?? "{}").decision).toMatchObject({ reason: "burn-expiring" });
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
    expect(text).toContain("Warning: harvestWeekHours is 13 in auto.json");
    expect(text).toContain("read as 15 h");
    expect(json.notices).toEqual([
      expect.objectContaining({ code: "week-window-invalid", field: "harvestWeekHours" }),
    ]);
    expect(json.harvestWeekHours).toBe(13);
  });

  it("given a window that is text, when config runs, then it does not fail and warns", async () => {
    // Given
    const { lab, commands } = await labWith({ nearResetWeekHours: "soon" });

    // When
    const run = await runCca(lab, commands, ["config"]);

    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("Warning: nearResetWeekHours is a value that is not a number");
    expect(run.out.join("\n")).toContain("week within 15 h");
  });
});

describe("W7: the 0 of the old rule", () => {
  it("given harvestWeekHours 0, when the monitor runs on a week 11 h away, then there is no burn (switch off, window 15) and config warns", async () => {
    // Given
    const { lab, commands } = await labWith({ harvestWeekHours: 0 });
    const inHours = (hours: number) => Math.round(lab.clock.now().getTime() / 1000 + hours * 3600);
    await seedUsage(lab, "a", 7, 88, inHours(3), inHours(11));
    await seedUsage(lab, "b", 20, 20, inHours(3), inHours(120));

    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--json"]);
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");

    // Then
    expect(JSON.parse(run.out.at(-1) ?? "{}").decision.reason).not.toBe("burn-expiring");
    expect(text).toContain(
      "harvestWeekHours is 0 in auto.json: it is read as the switch off with a 15 h window",
    );
    expect(text).toContain("within 15 h (default 15) with at least");
  });

  it("given nearResetWeekHours 0, when the monitor runs on a week 11 h away, then the burn still happens (the switch is untouched) and the near-reset window reads 15", async () => {
    // Given
    const { lab, commands } = await labWith({ nearResetWeekHours: 0 });
    const inHours = (hours: number) => Math.round(lab.clock.now().getTime() / 1000 + hours * 3600);
    await seedUsage(lab, "a", 7, 88, inHours(3), inHours(11));
    await seedUsage(lab, "b", 20, 20, inHours(3), inHours(120));

    // When
    const run = await runCca(lab, commands, [...UNATTENDED, "--json"]);
    const text = (await runCca(lab, commands, ["config"])).out.join("\n");

    // Then
    expect(JSON.parse(run.out.at(-1) ?? "{}").decision.reason).toBe("burn-expiring");
    expect(text).toContain("week within 15 h (default 15)");
    expect(text).toContain("Warning: nearResetWeekHours is 0");
  });
});
