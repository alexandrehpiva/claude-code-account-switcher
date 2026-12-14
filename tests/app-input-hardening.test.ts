import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { plainText } from "../src/app/channel.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { AppDriver, approve } from "./app-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

async function run(lab: Lab, args: string[], driver: AppDriver): Promise<void> {
  const program = new Command("cca").exitOverride();
  registerAppCommands(program, {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
  });
  await program.parseAsync(args, { from: "user" });
}

describe("input written before the question", () => {
  it("given an approval line already waiting on standard input, when the command asks, then that line is thrown away and the real answer decides", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const driver = new AppDriver(approve);
    driver.input.write(
      `${JSON.stringify({ event: "confirm", nonce: "made-up", method: "button", decision: "approve" })}\n`,
    );
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()).toBeUndefined();
    expect(driver.result()).toMatchObject({ key: "autoSwap", value: true });
  });

  it("given a line already waiting that would DENY, when the command asks, then it does not refuse because of it", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const driver = new AppDriver(approve);
    driver.input.write("not json at all\n");
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()).toBeUndefined();
  });
});

describe("plainText", () => {
  it.each([
    ["C1 control", "a\u0085b"],
    ["right-to-left override", "a‮b"],
    ["left-to-right isolate", "a⁦b"],
    ["pop directional isolate", "a⁩b"],
    ["left-to-right mark", "a‎b"],
    ["right-to-left mark", "a‏b"],
    ["zero width space", "a​b"],
    ["line separator", "a b"],
    ["byte order mark", "a﻿b"],
    ["escape", "a\u001Bb"],
  ])("given a %s inside the text, when cleaned, then only the visible text is left", (_name, text) => {
    // When
    const clean = plainText(text);
    // Then
    expect(clean).toBe("ab");
  });
});
