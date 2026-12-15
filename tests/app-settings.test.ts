import { readFile } from "node:fs/promises";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { SETTINGS } from "../src/app/settings.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { registerAutoCommands } from "../src/cli/auto-commands.js";
import { AppDriver, approve } from "./app-support.js";
import { createLab, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

async function newLab(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  return lab;
}

async function run(lab: Lab, args: string[], driver: AppDriver): Promise<void> {
  const program = new Command("cca").exitOverride();
  program.command("policy").description("stand-in for the registry's policy command");
  const deps = {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
  } as const;
  registerAppCommands(program, deps);
  registerAutoCommands(program, deps);
  await program.parseAsync(args, { from: "user" });
}

const readAuto = async (lab: Lab): Promise<Record<string, unknown> | null> =>
  readFile(lab.paths.autoConfigFile, "utf8")
    .then((text) => JSON.parse(text) as Record<string, unknown>)
    .catch(() => null);

describe("cca settings schema and get", () => {
  it("given a fresh install, when reading the schema, then every key has a type and the sensitive ones say so", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "schema", "--json"], driver);
    // Then
    const payload = JSON.parse(driver.printed.join("")) as {
      version: number;
      settings: { key: string; kind: string; confirmation: unknown }[];
    };
    expect(payload.version).toBe(1);
    expect(payload.settings.map((entry) => entry.key)).toEqual(SETTINGS.map((spec) => spec.key));
    expect(payload.settings.find((entry) => entry.key === "autoSwap")?.confirmation).toEqual({
      requiredFor: [true],
    });
    expect(payload.settings.find((entry) => entry.key === "wake.prompt")?.confirmation).toBe("required");
    expect(payload.settings.find((entry) => entry.key === "thresholdPercent")?.confirmation).toBe("none");
    expect(payload.settings.find((entry) => entry.key === "notify.command")?.confirmation).toEqual({
      requiredUnless: [null],
    });
  });

  it("given a fresh install, when reading the schema, then autoSwap defaults to on and the description says so", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "schema", "--json"], driver);
    // Then
    const payload = JSON.parse(driver.printed.join("")) as {
      settings: { key: string; default: unknown; description: string }[];
    };
    const autoSwap = payload.settings.find((entry) => entry.key === "autoSwap");
    expect(autoSwap?.default).toBe(true);
    expect(autoSwap?.description).toContain("On by default");
  });

  it("given no auto.json, when autoSwap=false is set, then it needs no confirmation and the file is written off with no authorization", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "autoSwap", "false", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      key: "autoSwap",
      value: false,
      previous: true,
      changed: true,
    });
    expect(await readAuto(lab)).toMatchObject({ enabled: false, unattended: false, authorizedBy: null });
  });

  it("given no auto.json, when reading all settings, then it shows the defaults and autoSwap on", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "get", "--json"], driver);
    // Then
    const payload = JSON.parse(driver.printed.join("")) as {
      settings: { key: string; value: unknown; isDefault: boolean }[];
    };
    expect(payload.settings.find((entry) => entry.key === "autoSwap")?.value).toBe(true);
    expect(payload.settings.every((entry) => entry.isDefault)).toBe(true);
    expect(await readAuto(lab)).toBeNull();
  });

  it("given CCA_AUTO_BURN_EXPIRING in the environment, when reading burnExpiring, then the effective value is shown too", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const program = new Command("cca").exitOverride();
    registerAppCommands(program, {
      env: {
        CCA_HOME: lab.paths.home,
        CCA_USER_HOME: lab.paths.userHome,
        CCA_KEYCHAIN_BACKEND: "file",
        CCA_AUTO_BURN_EXPIRING: "0",
      } as never,
      io: driver.io,
      setExitCode: driver.setExitCode,
      clock: lab.clock,
    });
    // When
    await program.parseAsync(["settings", "get", "burnExpiring", "--json"], { from: "user" });
    // Then
    const entry = (JSON.parse(driver.printed.join("")) as { settings: Record<string, unknown>[] })
      .settings[0];
    expect(entry?.value).toBe(true);
    expect(entry?.effective).toBe(false);
  });

  it("given an unknown key, when reading it, then the error envelope has the code unknown-setting", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "get", "nope", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("unknown-setting");
    expect(driver.exitCode).toBe(2);
  });
});

describe("cca settings set", () => {
  it("given a harmless setting, when set with --json, then it is saved without any confirmation", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({
      key: "thresholdPercent",
      value: 70,
      previous: 85,
      changed: true,
    });
    expect((await readAuto(lab))?.thresholdPercent).toBe(70);
    // The file is first created from the default: automatic swap stays on, recorded as authorized by "default".
    expect(await readAuto(lab)).toMatchObject({ enabled: true, unattended: true, authorizedBy: "default" });
  });

  it.each([
    ["thresholdPercent", "0", "invalid-value"],
    ["thresholdPercent", "101", "invalid-value"],
    ["thresholdPercent", "abc", "invalid-value"],
    ["preferClass", "other", "invalid-value"],
    ["moveToFirstReturn", "yes", "invalid-value"],
    ["unmeasuredSwapRounds", "1.5", "invalid-value"],
    ["wake.maxSessions", "51", "invalid-value"],
    ["notify.dialogTimeoutSeconds", "0", "invalid-value"],
  ])(
    "given %s=%s, when set, then it is refused as %s and auto.json is untouched",
    async (key, value, code) => {
      // Given
      const lab = await newLab();
      await run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], new AppDriver());
      const before = await readFile(lab.paths.autoConfigFile, "utf8");
      const driver = new AppDriver();
      // When
      await run(lab, ["settings", "set", key, value, "--json"], driver);
      // Then
      expect(driver.error()?.code).toBe(code);
      expect(driver.exitCode).not.toBe(0);
      expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(before);
    },
  );

  it("given a value that is already set, when set again, then changed is false", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], new AppDriver());
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join("")).changed).toBe(false);
  });

  it("given a nested notification setting, when set, then only that field changes", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "notify.kinds.swap", "false", "--json"], driver);
    await run(lab, ["settings", "set", "notify.channel", "os", "--json"], new AppDriver());
    // Then
    const notify = (await readAuto(lab))?.notify as Record<string, unknown>;
    expect(notify.channel).toBe("os");
    expect((notify.kinds as Record<string, unknown>).swap).toBe(false);
  });

  it("given autoSwap=true without the app mode, when set, then it is refused as not-confirmed and nothing is saved", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(driver.exitCode).toBe(2);
    expect(await readAuto(lab)).toBeNull();
  });

  it("given autoSwap=true in the app mode and the owner approving, when set, then it turns on, with the audit record", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(approve);
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toContain("confirm-required");
    expect(driver.lines.find((line) => line.event === "confirm-required")?.action).toBe("auto-swap-enable");
    expect(driver.result()).toMatchObject({ key: "autoSwap", value: true, previous: true });
    const config = await readAuto(lab);
    expect(config).toMatchObject({ enabled: true, unattended: true });
    const events = await readFile(lab.paths.eventsFile, "utf8");
    expect(events).toContain("app.action");
    expect(events).toContain("settings-set");
  });

  it("given autoSwap=true in the app mode and the owner denying, when set, then nothing changes", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver((question) =>
      JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "deny" }),
    );
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(await readAuto(lab)).toBeNull();
  });

  it("given autoSwap=false, when set without the app mode, then it turns off with no confirmation", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], new AppDriver(approve));
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "autoSwap", "false", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join("")).changed).toBe(true);
    expect(await readAuto(lab)).toMatchObject({ enabled: false, unattended: false });
  });

  it("given wake.mode=resume and wake.prompt, when set without the app mode, then both are refused; in app mode both ask", async () => {
    // Given
    const lab = await newLab();
    const plain = new AppDriver();
    // When
    await run(lab, ["settings", "set", "wake.mode", "resume", "--json"], plain);
    await run(lab, ["settings", "set", "wake.prompt", "continue", "--json"], plain);
    const app = new AppDriver(approve);
    await run(lab, ["settings", "set", "wake.mode", "resume", "--events", "jsonl"], app);
    await run(lab, ["settings", "set", "wake.mode", "notify", "--json"], new AppDriver());
    // Then
    expect(plain.lines.filter((line) => line.error?.code === "not-confirmed")).toHaveLength(2);
    expect(app.lines.find((line) => line.event === "confirm-required")?.action).toBe("settings-grant");
    expect((await readAuto(lab))?.wake).toMatchObject({ mode: "notify" });
  });
});

describe("cca auto enable and disable in structured modes", () => {
  it("given --json without the app mode, when enabling, then it follows the terminal rule and returns the payload", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["auto", "enable", "--threshold", "80", "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({ enabled: true, thresholdPercent: 80 });
    expect(await readAuto(lab)).toMatchObject({ enabled: true, unattended: true, thresholdPercent: 80 });
  });

  it("given an invalid threshold with --json, when enabling, then it is an invalid-value envelope and nothing is written", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["auto", "enable", "--threshold", "500", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
    expect(await readAuto(lab)).toBeNull();
  });

  it("given the app mode, when enabling, then it asks the owner first and a denial writes nothing", async () => {
    // Given
    const lab = await newLab();
    const denied = new AppDriver((question) =>
      JSON.stringify({ event: "confirm", nonce: question.nonce, method: "button", decision: "deny" }),
    );
    // When
    await run(lab, ["auto", "enable", "--events", "jsonl"], denied);
    // Then
    expect(denied.error()?.code).toBe("not-confirmed");
    expect(await readAuto(lab)).toBeNull();
    // When approved
    const approved = new AppDriver(approve);
    await run(lab, ["auto", "enable", "--events", "jsonl"], approved);
    // Then
    expect(approved.result()).toMatchObject({ enabled: true });
    expect(await readAuto(lab)).toMatchObject({ enabled: true });
  });

  it("given auto-swap on, when disabling with --json, then it turns off, and a second time reports changed false", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["auto", "enable", "--json"], new AppDriver());
    const first = new AppDriver();
    const second = new AppDriver();
    // When
    await run(lab, ["auto", "disable", "--json"], first);
    await run(lab, ["auto", "disable", "--json"], second);
    // Then
    expect(JSON.parse(first.printed.join("")).changed).toBe(true);
    expect(JSON.parse(second.printed.join("")).changed).toBe(false);
    expect(await readAuto(lab)).toMatchObject({ enabled: false, unattended: false });
  });

  it("given no flags, when enabling in the terminal, then the old text output is unchanged", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["auto", "enable"], driver);
    // Then
    expect(driver.printed[0]).toBe("Auto-swap turned ON. To turn it off: cca auto disable.");
    expect(driver.stderr).toEqual([]);
  });

  it("given an invalid threshold without flags, when enabling, then the old message goes to stderr with exit 2", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["auto", "enable", "--threshold", "0"], driver);
    // Then
    expect(driver.stderr).toEqual(["the threshold must be a percentage between 1 and 100"]);
    expect(driver.exitCode).toBe(2);
  });
});

describe("cca policy set", () => {
  const POLICY = {
    version: 1,
    isProposal: true,
    defaultAllowed: { classes: ["work"], ids: [] },
    folderRules: [{ glob: "**/x/**", allowed: { classes: ["personal"], ids: [] } }],
  };

  it("given a valid policy, when set, then it is written without the isProposal field", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["policy", "set", "--policy", JSON.stringify(POLICY), "--json"], driver);
    // Then
    expect(JSON.parse(driver.printed.join(""))).toMatchObject({ ok: true, folderRules: 1 });
    const saved = JSON.parse(await readFile(lab.paths.policyFile, "utf8")) as Record<string, unknown>;
    expect(saved.isProposal).toBeUndefined();
    expect(saved.version).toBe(1);
  });

  it.each([
    ["{not json", "invalid-value"],
    [JSON.stringify({ version: 2 }), "invalid-value"],
    [JSON.stringify([1]), "invalid-value"],
  ])(
    "given the policy %s, when set, then it is refused as %s and policy.json is not created",
    async (text, code) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();
      // When
      await run(lab, ["policy", "set", "--policy", text, "--json"], driver);
      // Then
      expect(driver.error()?.code).toBe(code);
      await expect(readFile(lab.paths.policyFile, "utf8")).rejects.toThrow();
    },
  );

  it("given the app mode, when setting the policy, then the audit event is recorded", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(lab, ["policy", "set", "--policy", JSON.stringify(POLICY), "--events", "jsonl"], driver);
    // Then
    expect(driver.result()).toMatchObject({ ok: true });
    expect(await readFile(lab.paths.eventsFile, "utf8")).toContain("policy-set");
  });
});

describe("review fixes: lost updates, what the button says, what the log keeps", () => {
  const LONG_PROMPT = `continue the work and ${"keep going ".repeat(40)}done`;

  it("given auto-swap on and the owner deciding on wake.mode=resume, when an auto disable happens meanwhile, then the answer is state-changed and the disable is NOT undone", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["auto", "enable", "--json"], new AppDriver());
    const driver = new AppDriver(async (question) => {
      await run(lab, ["auto", "disable", "--json"], new AppDriver());
      return approve(question);
    });
    // When
    await run(lab, ["settings", "set", "wake.mode", "resume", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("state-changed");
    expect(await readAuto(lab)).toMatchObject({
      enabled: false,
      unattended: false,
      wake: { mode: "notify" },
    });
  });

  it("given the owner deciding on auto enable, when another setting changes meanwhile, then it is state-changed and that change is kept", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["auto", "disable", "--json"], new AppDriver());
    await run(lab, ["settings", "set", "thresholdPercent", "80", "--json"], new AppDriver());
    const driver = new AppDriver(async (question) => {
      await run(lab, ["settings", "set", "thresholdPercent", "60", "--json"], new AppDriver());
      return approve(question);
    });
    // When
    await run(lab, ["auto", "enable", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("state-changed");
    expect(await readAuto(lab)).toMatchObject({ enabled: false, thresholdPercent: 60 });
  });

  it("given a change made while nobody was asked, when two settings are set one after the other, then both are kept (read, change, write under the lock)", async () => {
    // Given
    const lab = await newLab();
    // When
    await Promise.all([
      run(lab, ["settings", "set", "thresholdPercent", "70", "--json"], new AppDriver()),
      run(lab, ["settings", "set", "minMinutesBetweenSwaps", "15", "--json"], new AppDriver()),
    ]);
    // Then
    expect(await readAuto(lab)).toMatchObject({ thresholdPercent: 70, minMinutesBetweenSwaps: 15 });
  });

  it("given wake.mode=resume with a prompt and a threshold, when auto enable asks, then the button text says the limit, the resume and the whole prompt", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await run(
      lab,
      [
        "auto",
        "enable",
        "--threshold",
        "70",
        "--wake-mode",
        "resume",
        "--wake-prompt",
        LONG_PROMPT,
        "--events",
        "jsonl",
      ],
      driver,
    );
    // Then
    const summary = String(driver.lines.find((line) => line.event === "confirm-required")?.summary);
    expect(summary).toContain("70%");
    expect(summary).toContain("resume");
    expect(summary).toContain(LONG_PROMPT);
    expect(driver.result()).toMatchObject({ enabled: true });
  });

  it("given wake.mode=resume already set, when autoSwap=true is set, then the button text also says what the resume will type", async () => {
    // Given
    const lab = await newLab();
    await run(lab, ["settings", "set", "wake.mode", "resume", "--events", "jsonl"], new AppDriver(approve));
    await run(
      lab,
      ["settings", "set", "wake.prompt", "carry on", "--events", "jsonl"],
      new AppDriver(approve),
    );
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "autoSwap", "true", "--events", "jsonl"], driver);
    // Then
    const summary = String(driver.lines.find((line) => line.event === "confirm-required")?.summary);
    expect(summary).toContain("resume");
    expect(summary).toContain("carry on");
  });

  it("given a 500 character prompt, when wake.prompt is set in the app mode, then the button shows all of it and the log keeps only its length and hash", async () => {
    // Given
    const lab = await newLab();
    const prompt = LONG_PROMPT.padEnd(480, "x");
    const driver = new AppDriver();
    // When
    await run(lab, ["settings", "set", "wake.prompt", prompt, "--events", "jsonl"], driver);
    // Then
    const summary = String(driver.lines.find((line) => line.event === "confirm-required")?.summary);
    expect(summary).toContain(prompt);
    const events = await readFile(lab.paths.eventsFile, "utf8");
    expect(events).not.toContain("keep going");
    expect(events).toContain(`length ${prompt.length}`);
    expect(events).toMatch(/sha256 [0-9a-f]{12}/u);
  });

  it("given auto enable with a prompt in the app mode, when it finishes, then the log does not hold the prompt", async () => {
    // Given
    const lab = await newLab();
    // When
    await run(
      lab,
      ["auto", "enable", "--wake-mode", "resume", "--wake-prompt", LONG_PROMPT, "--events", "jsonl"],
      new AppDriver(),
    );
    // Then
    expect(await readFile(lab.paths.eventsFile, "utf8")).not.toContain("keep going");
  });
});
