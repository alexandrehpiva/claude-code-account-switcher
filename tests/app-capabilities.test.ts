import type { Command } from "commander";
import { describe, expect, it } from "vitest";
import { FEATURE_COMMANDS, supportedFeatures } from "../src/app/protocol.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { buildProgram } from "../src/cli/program.js";
import { type CaptureDeps, runCommand } from "./app-support.js";

function hasCommand(program: Command, path: readonly string[]): boolean {
  let current: Command | undefined = program;
  for (const name of path) {
    current = current?.commands.find((command) => command.name() === name);
  }
  return current !== undefined;
}

describe("cca capabilities", () => {
  it("given the app protocol, when asking for capabilities as JSON, then it answers version 1 with the cca version, the protocol and the features", async () => {
    // Given
    const register = (program: Command, base: CaptureDeps) =>
      registerAppCommands(program, { ...base, version: "9.9.9" });
    // When
    const result = await runCommand(register, ["capabilities", "--json"]);
    // Then
    expect(result.exitCode).toBe(0);
    const answer = JSON.parse(result.out.join("\n")) as Record<string, unknown>;
    expect(answer).toEqual({
      version: 1,
      cca: "9.9.9",
      protocol: 1,
      features: [...supportedFeatures()],
    });
  });

  it("given the app protocol, when listing features, then auto-explain, week-expiry, auto-modes, priority, auto-default-on, notify-config and effective-slack-status are there and the earlier ones are unchanged", () => {
    // Given / When
    const features = supportedFeatures();
    // Then
    expect(features).toEqual([
      "usage-tokens",
      "error-json",
      "swap-json",
      "app-confirm",
      "account-events",
      "account-manage",
      "settings-json",
      "scheduler-json",
      "auto-explain",
      "week-expiry",
      "auto-modes",
      "priority",
      "auto-default-on",
      "notify-config",
      "effective-slack-status",
    ]);
  });

  it("given no flag, when asking for capabilities, then it prints one readable line per fact", async () => {
    // Given
    const register = (program: Command, base: CaptureDeps) =>
      registerAppCommands(program, { ...base, version: "9.9.9" });
    // When
    const result = await runCommand(register, ["capabilities"]);
    // Then
    expect(result.out[0]).toBe("cca 9.9.9, app protocol 1");
    expect(result.out[1]).toContain("usage-tokens");
  });

  it("given the week-expiry work, when asking for capabilities, then the feature week-expiry is listed", async () => {
    // Given
    const register = (program: Command, base: CaptureDeps) =>
      registerAppCommands(program, { ...base, version: "9.9.9" });

    // When
    const result = await runCommand(register, ["capabilities", "--json"]);

    // Then
    const answer = JSON.parse(result.out.join("\n")) as { features: string[] };
    expect(answer.features).toContain("week-expiry");
    expect(supportedFeatures()).toContain("week-expiry");
  });

  it("given the modes work, when asking for capabilities, then the feature auto-modes is announced and stands on the settings, the exclusion command and auto status", async () => {
    // Given
    const register = (program: Command, base: CaptureDeps) =>
      registerAppCommands(program, { ...base, version: "9.9.9" });

    // When
    const result = await runCommand(register, ["capabilities", "--json"]);

    // Then
    const answer = JSON.parse(result.out.join("\n")) as { features: string[] };
    expect(answer.features).toContain("auto-modes");
    expect(FEATURE_COMMANDS["auto-modes"].map((path) => path.join(" "))).toContain("account set-auto-swap");
  });

  it("given the notification settings, when asking for capabilities, then notify-config is announced and stands on the settings and the two notify commands", async () => {
    // Given
    const register = (program: Command, base: CaptureDeps) =>
      registerAppCommands(program, { ...base, version: "9.9.9" });
    // When
    const result = await runCommand(register, ["capabilities", "--json"]);
    // Then
    const answer = JSON.parse(result.out.join("\n")) as { features: string[] };
    expect(answer.features).toContain("notify-config");
    expect(FEATURE_COMMANDS["notify-config"].map((path) => path.join(" "))).toEqual([
      "settings get",
      "settings set",
      "settings schema",
      "notify status",
      "notify test",
    ]);
  });

  it("given every announced feature, when the real command tree is built, then each feature stands on commands that exist (a feature never promises what is missing)", () => {
    // Given
    const program = buildProgram();
    // When / Then
    for (const feature of supportedFeatures()) {
      const paths = FEATURE_COMMANDS[feature];
      expect(paths.length).toBeGreaterThan(0);
      for (const path of paths) {
        expect(hasCommand(program, path), `${feature}: ${path.join(" ")}`).toBe(true);
      }
    }
  });

  it("given the priority commands, when asking for capabilities, then the feature `priority` is announced and stands on start, stop, extend and status", () => {
    // Given
    const program = buildProgram();
    // When / Then
    expect(supportedFeatures()).toContain("priority");
    for (const path of FEATURE_COMMANDS.priority) {
      expect(hasCommand(program, path), path.join(" ")).toBe(true);
    }
    expect(FEATURE_COMMANDS.priority.map((path) => path.join(" "))).toEqual([
      "priority start",
      "priority stop",
      "priority extend",
      "priority status",
    ]);
  });
});
