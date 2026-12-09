import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { DeliveryCode } from "../src/auto/swap-delivery.js";
import { registerSwapCommands } from "../src/cli/swap-commands.js";
import { HotSwapper, type SwapConfig } from "../src/swap/swapper.js";
import { activeId, enable, FakeCommands, runCca, seedUsage, setup } from "./auto-unattended-support.js";
import { clockSleep, patchConfig, SECOND, swapEvents, touchSlot } from "./incident-support.js";
import { createLab, KEYCHAIN_ACCOUNT } from "./swap-helpers.js";

const RUN = ["--apply", "--unattended"];

/** Account `a` is full (urgent exit), the slot was written 5 s ago, the strict window is the default 10 s. */
async function urgentSetup(urgentRecentWriteMs: number) {
  const lab = await setup([
    { id: "a", cls: "work", label: "Work A" },
    { id: "b", cls: "work", label: "Work B" },
  ]);
  const commands = new FakeCommands();
  await enable(lab, commands);
  await patchConfig(lab, { urgentRecentWriteMs });
  await seedUsage(lab, "a", 100);
  await seedUsage(lab, "b", 10);
  await touchSlot(lab, new Date(lab.clock.now().getTime() - 5 * SECOND));
  return { lab, commands };
}

describe("urgentRecentWriteMs from auto.json reaches the swapper (unattended path)", () => {
  it("given an urgent window of 1 s and a slot written 5 s ago, when the unattended run swaps, then it commits at the first attempt", async () => {
    // Given
    const { lab, commands } = await urgentSetup(1000);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect(await activeId(lab)).toBe("b");
    expect((await swapEvents(lab)).map((event) => event.reason)).toEqual([DeliveryCode.Committed]);
  });

  it("given the same slot and an urgent window of 8 s, when the unattended run swaps, then the first attempt is refused for the recent write", async () => {
    // Given
    const { lab, commands } = await urgentSetup(8000);
    // When
    await runCca(lab, commands, RUN, { sleep: clockSleep(lab, null) });
    // Then
    expect((await swapEvents(lab)).map((event) => event.reason)[0]).toBe(DeliveryCode.RefusedRecentWrite);
  });
});

describe("urgentRecentWriteMs from auto.json reaches the swapper (cca swap path)", () => {
  async function seenConfig(prepare: (lab: Awaited<ReturnType<typeof createLab>>) => Promise<void>) {
    const lab = await createLab();
    await prepare(lab);
    let seen: SwapConfig | undefined;
    const program = new Command("cca").exitOverride();
    registerSwapCommands(program, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: { out: () => {}, err: () => {} },
      setExitCode: () => {},
      keychainAccount: KEYCHAIN_ACCOUNT,
      createSwapper: (config) => {
        seen = config;
        return new HotSwapper(config);
      },
    });
    await program.parseAsync(["swap", "b", "--dry-run"], { from: "user" });
    await lab.cleanup();
    return seen;
  }

  it("given auto.json with an urgent window of 750 ms, when cca swap builds the swapper, then the config carries 750", async () => {
    const seen = await seenConfig(async (lab) => {
      await new AutoConfigStore(lab.paths.autoConfigFile).save({
        ...(await import("../src/auto/auto-config.js")).defaultAutoConfig(),
        urgentRecentWriteMs: 750,
      });
    });
    expect(seen?.urgentRecentWriteWindowMs).toBe(750);
  });

  it("given no auto.json, when cca swap builds the swapper, then no window is set and the engine default applies", async () => {
    const seen = await seenConfig(async () => {});
    expect(seen?.urgentRecentWriteWindowMs).toBeUndefined();
  });

  it("given an auto.json that is not valid, when cca swap builds the swapper, then the swap is not blocked and the default applies", async () => {
    const seen = await seenConfig(async (lab) => {
      const { writeFile, mkdir } = await import("node:fs/promises");
      await mkdir(lab.paths.home, { recursive: true });
      await writeFile(lab.paths.autoConfigFile, "{ not json");
    });
    expect(seen?.urgentRecentWriteWindowMs).toBeUndefined();
  });
});
