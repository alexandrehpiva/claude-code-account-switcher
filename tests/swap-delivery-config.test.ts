import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import {
  AutoConfigStore,
  autoConfigSchema,
  DEFAULT_RUN_LOCK_WAIT_SECONDS,
  DEFAULT_SWAP_PERSIST_MINUTES,
  DEFAULT_SWAP_RETRY_INITIAL_MS,
  DEFAULT_SWAP_RETRY_MAX_MS,
  DEFAULT_SWAP_SLOW_NOTIFY_SECONDS,
  DEFAULT_URGENT_RECENT_WRITE_MS,
  defaultAutoConfig,
} from "../src/auto/auto-config.js";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { systemClock } from "../src/core/types.js";
import { SwapOutcome } from "../src/swap/constants.js";
import { SwapLock } from "../src/swap/lock.js";
import { enable, FakeCommands, runCca, setup } from "./auto-unattended-support.js";
import { createLabWithAAndB, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) await labs.pop()?.cleanup();
});

describe("auto.json: swap delivery parameters", () => {
  it("given a default config, when read, then the delivery fields carry the documented defaults", () => {
    // When
    const config = defaultAutoConfig();
    // Then
    expect(config).toMatchObject({
      swapPersistMinutes: 5,
      swapRetryInitialMs: 2000,
      swapRetryMaxMs: 5000,
      urgentRecentWriteMs: 2000,
      runLockWaitSeconds: 30,
      swapSlowNotifySeconds: 30,
    });
    expect([
      DEFAULT_SWAP_PERSIST_MINUTES,
      DEFAULT_SWAP_RETRY_INITIAL_MS,
      DEFAULT_SWAP_RETRY_MAX_MS,
      DEFAULT_URGENT_RECENT_WRITE_MS,
      DEFAULT_RUN_LOCK_WAIT_SECONDS,
      DEFAULT_SWAP_SLOW_NOTIFY_SECONDS,
    ]).toEqual([5, 2000, 5000, 2000, 30, 30]);
  });

  it("given an auto.json written before these fields existed, when loaded, then the defaults fill in", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const legacy = {
      version: 1,
      enabled: true,
      unattended: true,
      authorizedBy: "test",
      authorizedAt: "2026-12-01T00:00:00.000Z",
    };
    await mkdir(lab.paths.home, { recursive: true });
    await writeFile(lab.paths.autoConfigFile, JSON.stringify(legacy));
    // When
    const loaded = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    // Then
    expect(loaded?.swapPersistMinutes).toBe(5);
    expect(loaded?.runLockWaitSeconds).toBe(30);
  });

  it("given an initial retry wait above the maximum, when validated, then the config is rejected", () => {
    // When
    const parsed = autoConfigSchema.safeParse({
      ...defaultAutoConfig(),
      swapRetryInitialMs: 6000,
      swapRetryMaxMs: 5000,
    });
    // Then
    expect(parsed.success).toBe(false);
  });

  it.each([
    ["swapPersistMinutes", -1],
    ["swapRetryInitialMs", 10],
    ["urgentRecentWriteMs", -5],
    ["runLockWaitSeconds", -1],
  ])("given %s = %s, when validated, then the config is rejected", (key, value) => {
    expect(autoConfigSchema.safeParse({ ...defaultAutoConfig(), [key]: value }).success).toBe(false);
  });
});

describe("cca auto enable: swap delivery options", () => {
  it("given the delivery options, when enabling, then they are saved and shown by cca auto config", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    const run = await runCca(lab, commands, [
      "enable",
      "--authorized-by",
      "test",
      "--swap-persist-min",
      "8",
      "--swap-retry-initial-ms",
      "1000",
      "--swap-retry-max-ms",
      "4000",
      "--urgent-recent-write-ms",
      "1500",
      "--run-lock-wait-seconds",
      "45",
      "--swap-slow-notify-seconds",
      "20",
    ]);
    const shown = await runCca(lab, commands, ["config"]);
    // Then
    expect(run.exitCode).toBe(0);
    const saved = await new AutoConfigStore(lab.paths.autoConfigFile).load();
    expect(saved).toMatchObject({
      swapPersistMinutes: 8,
      swapRetryInitialMs: 1000,
      swapRetryMaxMs: 4000,
      urgentRecentWriteMs: 1500,
      runLockWaitSeconds: 45,
      swapSlowNotifySeconds: 20,
    });
    expect(shown.out.join("\n")).toContain("Swap delivery: an urgent swap retries for up to 8 min");
    expect(shown.out.join("\n")).toContain("1000-4000 ms");
  });

  it("given an initial wait above the maximum, when enabling, then it is refused and nothing is saved", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), [
      "enable",
      "--swap-retry-initial-ms",
      "9000",
      "--swap-retry-max-ms",
      "4000",
    ]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain(
      "--swap-retry-initial-ms must not be greater than --swap-retry-max-ms",
    );
    expect(await new AutoConfigStore(lab.paths.autoConfigFile).load()).toBeNull();
  });

  it("given a persistence value below the minimum, when enabling, then it is refused", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    // When
    const run = await runCca(lab, new FakeCommands(), ["enable", "--swap-persist-min", "-2"]);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("--swap-persist-min must be a number greater than or equal to 0");
  });

  it("given a default enable, when run twice, then the delivery options keep their current values", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await runCca(lab, commands, ["enable", "--swap-persist-min", "9"]);
    // When
    await enable(lab, commands);
    // Then
    expect((await new AutoConfigStore(lab.paths.autoConfigFile).load())?.swapPersistMinutes).toBe(9);
  });
});

describe("cca swap --wait", () => {
  async function runSwap(
    lab: Lab,
    args: string[],
  ): Promise<{ out: string[]; err: string[]; exitCode: number }> {
    const result = { out: [] as string[], err: [] as string[], exitCode: 0 };
    const program = new Command("cca").exitOverride();
    registerSwapCommands(program, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: { out: (text) => result.out.push(text), err: (text) => result.err.push(text) },
      setExitCode: (code) => {
        result.exitCode = code;
      },
      keychainAccount: KEYCHAIN_ACCOUNT,
    });
    await program.parseAsync(args, { from: "user" });
    return result;
  }

  it("given another swap holding the lock and no --wait, when swapping, then it is refused at once", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const held = await new SwapLock(join(lab.paths.home, "swap.lock"), systemClock, 600_000).acquire();
    // When
    const run = await runSwap(lab, ["swap", "b", "--recent-window-ms", "0"]);
    await held.release();
    // Then
    expect(run.out.join("\n") + run.err.join("\n")).toContain("another swap is in progress");
    expect(run.exitCode).not.toBe(0);
  });

  it("given another swap that finishes while queued, when swapping with --wait, then it takes the lock and swaps", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const held = await new SwapLock(join(lab.paths.home, "swap.lock"), systemClock, 600_000).acquire();
    setTimeout(() => void held.release(), 150);
    // When
    const run = await runSwap(lab, ["swap", "b", "--recent-window-ms", "0", "--wait", "5"]);
    // Then
    expect(run.exitCode).toBe(0);
    expect(run.out.join("\n")).toContain("active account is now b");
    expect(run.out.join("\n")).not.toContain("taken over");
    expect((await lab.swapper().loadState()).activeAccountId).toBe("b");
    expect(SwapOutcome.Committed).toBe("committed");
  });

  it.each(["-1", "abc"])(
    "given --wait %s, when swapping, then it is refused before anything is touched",
    async (value) => {
      // Given
      const lab = await createLabWithAAndB();
      labs.push(lab);
      // When
      const run = await runSwap(lab, ["swap", "b", "--wait", value]);
      // Then
      expect(run.exitCode).toBe(2);
      expect(run.err.join("\n")).toContain("--wait must be a number of seconds");
      expect((await lab.swapper().loadState()).activeAccountId).toBe("a");
    },
  );
});
