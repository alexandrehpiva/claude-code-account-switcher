import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { registerSwapCommands, type SwapCliDeps } from "../src/cli/swap-commands.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { AppDriver, type AppReply, approve } from "./app-support.js";
import { createLabWithAAndB, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

async function newLab(): Promise<Lab> {
  const lab = await createLabWithAAndB();
  labs.push(lab);
  return lab;
}

function envOf(lab: Lab) {
  return { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" };
}

async function runSwap(
  lab: Lab,
  args: string[],
  driver: AppDriver,
  extra: Partial<SwapCliDeps> = {},
): Promise<void> {
  const program = new Command("cca").exitOverride();
  registerSwapCommands(program, {
    env: envOf(lab),
    io: driver.io,
    setExitCode: driver.setExitCode,
    keychainAccount: KEYCHAIN_ACCOUNT,
    clock: lab.clock,
    appInput: driver.input,
    appConfirmTimeoutMs: 60_000,
    appMinRecentWindowMs: 0,
    ...extra,
  });
  // The fixtures were written a moment ago: the recent-write window is off unless a test sets it.
  const window = args.includes("--recent-window-ms") ? [] : ["--recent-window-ms", "0"];
  await program.parseAsync([...args, ...window], { from: "user" });
}

async function allText(directory: string): Promise<string> {
  const entries = await readdir(directory, { withFileTypes: true, recursive: true }).catch(() => []);
  const texts = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map((entry) => readFile(join(entry.parentPath, entry.name), "utf8").catch(() => "")),
  );
  return texts.join("\n");
}

async function journalOrigins(lab: Lab): Promise<(string | undefined)[]> {
  return (await lab.swapper().listJournal()).map((record) => record.origin);
}

function secretsOf(lab: Lab): string[] {
  return ["a", "b"].flatMap((tag) => {
    const account = lab.accounts[tag];
    return account === undefined ? [] : [...account.secrets(1)];
  });
}

describe("cca swap --json", () => {
  it("given a lab, when swapping with --json, then stdout is the MCP object plus version and the slot changed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--json"], driver);
    // Then
    const body = JSON.parse(driver.printed.join("\n")) as Record<string, unknown>;
    expect(body).toMatchObject({ version: 1, outcome: "committed", from: "a", to: "b" });
    expect(typeof body.journalId).toBe("string");
    expect(Array.isArray(body.messages)).toBe(true);
    expect(driver.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
    expect(await journalOrigins(lab)).toEqual(["manual-swap"]);
  });

  it("given a lab, when planning with --dry-run --json, then it says dryRun with the plan and changes nothing", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--dry-run", "--json"], driver);
    // Then
    const body = JSON.parse(driver.printed.join("\n")) as { dryRun?: boolean; plan?: unknown[] };
    expect(body.dryRun).toBe(true);
    expect(body.plan?.length).toBeGreaterThan(0);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given the real login, when swapping with --json and without --live, then the envelope says live-required, exit 2, and nothing changed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--json"], driver, { platform: "linux", realHome: lab.paths.userHome });
    // Then
    expect(driver.error()?.code).toBe("live-required");
    expect(driver.exitCode).toBe(2);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given the real login and --live with the typed word in a terminal, when swapping with --json, then it works exactly as in the terminal and the question goes to stderr", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    const asked: string[] = [];
    // When
    await runSwap(lab, ["swap", "b", "--json", "--live"], driver, {
      platform: "linux",
      realHome: lab.paths.userHome,
      isInteractive: () => true,
      ask: (question) => {
        asked.push(question);
        return Promise.resolve("confirm");
      },
    });
    // Then
    expect(asked).toHaveLength(1);
    expect(JSON.parse(driver.printed.join("\n"))).toMatchObject({ outcome: "committed", to: "b" });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
  });

  it("given the real login and a wrong typed word, when swapping with --json --live, then it is not-confirmed and nothing changed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--json", "--live"], driver, {
      platform: "linux",
      realHome: lab.paths.userHome,
      isInteractive: () => true,
      ask: () => Promise.resolve("yes"),
    });
    // Then
    expect(driver.error()?.code).toBe("not-confirmed");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given an unknown account, when swapping with --json, then the envelope says unknown-account", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "ghost", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("unknown-account");
    expect(driver.exitCode).toBe(1);
  });

  it("given the slot was written a moment ago, when swapping with --json, then the envelope says recent-write with the outcome and messages in the detail", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--json", "--recent-window-ms", "600000"], driver);
    // Then
    const error = driver.error();
    expect(error?.code).toBe("recent-write");
    expect(error?.detail).toMatchObject({ outcome: "refused", to: "b" });
    expect(driver.exitCode).toBe(1);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given an account that is registered nowhere, when --restore is asked with --json, then it is refused as a terminal-only command", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--restore", "any", "--json"], driver);
    // Then
    expect(driver.error()?.code).toBe("invalid-input");
  });
});

describe("cca swap in the app mode", () => {
  it("given the owner presses the button, when swapping, then the events are confirm-required, confirmed, result; the slot changed and the journal says app", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toEqual(["confirm-required", "confirmed", "result"]);
    const question = driver.lines[0];
    expect(question).toMatchObject({ method: "button", action: "swap" });
    expect(question?.summary).toContain("to");
    expect(driver.result()).toMatchObject({ outcome: "committed", from: "a", to: "b" });
    expect(driver.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
    expect(await journalOrigins(lab)).toEqual(["app"]);
    const events = await readFile(lab.paths.eventsFile, "utf8");
    expect(events).toContain('"origin":"app"');
    expect(events).toContain("confirmed in the app: button");
  });

  it("given the owner says no, when swapping, then it is not-confirmed (denied), exit 2, and the slot and the journal are untouched", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver((q) =>
      JSON.stringify({ event: "confirm", nonce: q.nonce, method: "button", decision: "deny" }),
    );
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()).toMatchObject({ code: "not-confirmed", detail: { reason: "denied" } });
    expect(driver.exitCode).toBe(2);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
    expect(await journalOrigins(lab)).toEqual([]);
  });

  it.each([
    [
      "a wrong nonce",
      (_q: { nonce?: string }) =>
        JSON.stringify({ event: "confirm", nonce: "forged", method: "button", decision: "approve" }),
      "wrong-nonce",
    ],
    ["the typed word instead of the structured answer", () => "confirm", "invalid-answer"],
  ])("given %s, when swapping, then nothing is changed", async (_name, make, reason) => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(make as AppReply);
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()).toMatchObject({ code: "not-confirmed", detail: { reason } });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
    expect(await journalOrigins(lab)).toEqual([]);
  });

  it("given nobody answers, when the wait ends, then it is not-confirmed (timeout) and nothing changed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver(() => null);
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver, { appConfirmTimeoutMs: 30 });
    // Then
    expect(driver.error()).toMatchObject({ code: "not-confirmed", detail: { reason: "timeout" } });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given the answer comes after the request expired, when swapping, then it is not-confirmed (expired) and nothing changed", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver((question) => {
      lab.clock.advance(60_001);
      return approve(question);
    });
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()).toMatchObject({ code: "not-confirmed", detail: { reason: "expired" } });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given the answer to a first request is sent again on a second command, when it runs, then it is refused (no replay across commands)", async () => {
    // Given
    const lab = await newLab();
    const first = new AppDriver();
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], first);
    const recorded = first.lines.find((line) => line.event === "confirm-required");
    const replay = new AppDriver(() =>
      JSON.stringify({ event: "confirm", nonce: recorded?.nonce, method: "button", decision: "approve" }),
    );
    // When
    await runSwap(lab, ["swap", "a", "--events", "jsonl"], replay);
    // Then
    expect(replay.error()).toMatchObject({ code: "not-confirmed", detail: { reason: "wrong-nonce" } });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
  });

  it("given the account is already active, when swapping to it, then it says noop without asking anything", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "a", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toEqual(["result"]);
    expect(driver.result()).toMatchObject({ outcome: "noop", to: "a" });
  });

  it("given a dry run in the app mode, when planning, then nothing is asked and nothing changes", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--dry-run", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toEqual(["result"]);
    expect(driver.result()).toMatchObject({ dryRun: true });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given a swap was done, when undoing in the app mode, then the owner is asked, the account comes back and the journal says app", async () => {
    // Given
    const lab = await newLab();
    await runSwap(lab, ["swap", "b", "--json"], new AppDriver());
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--undo", "--events", "jsonl"], driver);
    // Then
    expect(driver.lines[0]).toMatchObject({ event: "confirm-required", action: "undo" });
    expect(driver.result()).toMatchObject({ outcome: "committed", from: "b", to: "a" });
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
    expect(await journalOrigins(lab)).toEqual(["manual-swap", "app"]);
  });

  it("given another swap happens while waiting for the confirmation of an undo, when the owner confirms, then it refuses with state-changed and changes nothing more", async () => {
    // Given
    const lab = await newLab();
    await runSwap(lab, ["swap", "b", "--json"], new AppDriver());
    const driver = new AppDriver(async (question) => {
      await lab.swapper().undo(); // another actor undoes the swap while the owner is deciding
      return approve(question);
    });
    // When
    await runSwap(lab, ["swap", "--undo", "--events", "jsonl"], driver);
    // Then
    expect(driver.error()?.code).toBe("state-changed");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
    expect((await lab.swapper().listJournal()).filter((r) => r.outcome === "committed")).toHaveLength(2);
  });

  it("given nothing to undo, when undoing in the app mode, then it does not ask and reports the refusal", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--undo", "--events", "jsonl"], driver);
    // Then
    expect(driver.events()).toEqual([]);
    expect(driver.error()?.code).toBe("swap-refused");
  });

  it("given an invalid --confirm-timeout, when swapping in the app mode, then it is invalid-value", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl", "--confirm-timeout", "1"], driver, {
      appConfirmTimeoutMs: undefined as unknown as number,
    });
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
  });

  it("given the whole conversation, when scanned, then no credential, e-mail or identifier of the fictional accounts appears in the output, the journal or the log", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl"], driver);
    // Then
    const haystack = `${driver.all()}\n${await allText(lab.paths.journalDir)}\n${await readFile(lab.paths.eventsFile, "utf8")}`;
    for (const secret of secretsOf(lab)) expect(haystack).not.toContain(secret);
  });
});

describe("review fixes: recent-write window, undo with dry-run, undo race", () => {
  it.each([
    ["NaN", "abc"],
    ["empty", ""],
    ["negative", "-5"],
    ["fraction", "1.5"],
  ])(
    "given --recent-window-ms %s, when swapping with --json, then it is invalid-value and nothing changes",
    async (_name, value) => {
      // Given
      const lab = await newLab();
      const driver = new AppDriver();
      // When
      await runSwap(lab, ["swap", "b", "--json", "--recent-window-ms", value], driver);
      // Then
      expect(driver.error()?.code).toBe("invalid-value");
      expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
    },
  );

  it("given the real minimum of the app mode, when an app asks for a window of 0, then it is refused and the default window stays", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--events", "jsonl", "--recent-window-ms", "0"], driver, {
      appMinRecentWindowMs: 10_000,
    });
    // Then
    expect(driver.error()?.code).toBe("invalid-value");
    expect(driver.events()).not.toContain("confirm-required");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it("given --json alone and the terminal rule, when the window is 0, then it is allowed as before", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--json", "--recent-window-ms", "0"], driver, {
      appMinRecentWindowMs: 10_000,
    });
    // Then
    expect(driver.result() ?? JSON.parse(driver.printed.join("\n"))).toMatchObject({ outcome: "committed" });
  });

  it("given a terminal command with a bad window, when it runs, then it says so and exits 2", async () => {
    // Given
    const lab = await newLab();
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "b", "--recent-window-ms", "abc"], driver);
    // Then
    expect(driver.stderr.join("\n")).toContain("--recent-window-ms must be a whole number");
    expect(driver.exitCode).toBe(2);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.a?.credential(1));
  });

  it.each([["--json"], ["--events"]])(
    "given --undo with --dry-run (%s), when it runs, then it is refused and the last swap is NOT undone",
    async (mode) => {
      // Given
      const lab = await newLab();
      await runSwap(lab, ["swap", "b", "--json"], new AppDriver());
      const driver = new AppDriver();
      const flags = mode === "--json" ? ["--json"] : ["--events", "jsonl"];
      // When
      await runSwap(lab, ["swap", "--undo", "--dry-run", ...flags], driver);
      // Then
      expect(driver.error()?.code).toBe("invalid-input");
      expect(driver.events()).not.toContain("confirm-required");
      expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
    },
  );

  it("given --undo with --dry-run in the terminal, when it runs, then it is refused with exit 2 and nothing is undone", async () => {
    // Given
    const lab = await newLab();
    await runSwap(lab, ["swap", "b", "--json"], new AppDriver());
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--undo", "--dry-run"], driver);
    // Then
    expect(driver.exitCode).toBe(2);
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
  });

  it("given the last swap changes between reading it and undoing it, when no question was needed, then it still refuses with state-changed", async () => {
    // Given
    const lab = await newLab();
    await runSwap(lab, ["swap", "b", "--json"], new AppDriver());
    const driver = new AppDriver();
    // When
    await runSwap(lab, ["swap", "--undo", "--events", "jsonl"], driver, {
      createSwapper: (config) => {
        const swapper = new HotSwapper(config);
        const original = swapper.lastUndoable.bind(swapper);
        let calls = 0;
        swapper.lastUndoable = async () => {
          calls += 1;
          return calls === 1 ? undefined : original();
        };
        return swapper;
      },
    });
    // Then
    expect(driver.error()?.code).toBe("state-changed");
    expect(await lab.readSlotCredential()).toBe(lab.accounts.b?.credential(1));
  });
});
