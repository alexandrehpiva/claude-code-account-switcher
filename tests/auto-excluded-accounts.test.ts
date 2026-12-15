import { readFile, utimes } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { readAutoModes, updateAutoModes } from "../src/auto/modes-store.js";
import {
  decideUnattended,
  RejectionCode,
  UnattendedAction,
  UnattendedReason,
} from "../src/auto/unattended-decision.js";
import { registerAppCommands } from "../src/cli/app-commands.js";
import { registerPriorityCommands } from "../src/cli/priority-commands.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import { NotifyChannel } from "../src/notify/notifier.js";
import { chooseAccount, Urgency } from "../src/policy/choose.js";
import { PROPOSED_POLICY } from "../src/policy/schema.js";
import { swapPatiently } from "../src/swap/patient-swap.js";
import { AppDriver } from "./app-support.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";
import { balanceInput } from "./balance-support.js";
import {
  account,
  ForbiddenRunner,
  runRegistry,
  seedRegistry,
  seedSwapState,
  seedUsage as seedUsageBox,
} from "./integration-support.js";
import { FakeClock, makeSandbox, NOW } from "./registry-support.js";
import { KEYCHAIN_ACCOUNT, type Lab, listFiles } from "./swap-helpers.js";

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

const exclude = (lab: Lab, ...ids: string[]) =>
  updateAutoModes(lab.paths, (modes) => ({ ...modes, excludedAccounts: ids }));

describe("the decision: an excluded account is never a destination", () => {
  const exitingA = {
    active: "a",
    accounts: { a: { five: 95 }, b: { five: 5 }, c: { five: 40 } },
  } as const;

  it("given the best destination is excluded, when the active account must leave, then it goes to the next one and says why in rejected", () => {
    // Given
    const input = { ...balanceInput(exitingA), excludedAccounts: ["b"] };

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Swap);
    expect(decision.to).toBe("c");
    expect(decision.rejected).toContainEqual({ accountId: "b", reason: RejectionCode.ExcludedByOwner });
    expect(RejectionCode.ExcludedByOwner).toBe("excluded-by-owner");
  });

  it("given nothing is excluded, when the same input decides, then the best account is used (the control)", () => {
    // When
    const decision = decideUnattended(balanceInput(exitingA));

    // Then
    expect(decision.to).toBe("b");
  });

  it("given the active account is excluded, when it is within its limit, then it is not forced out", () => {
    // Given
    const input = {
      ...balanceInput({ active: "a", accounts: { a: { five: 30 }, b: { five: 5 }, c: { five: 5 } } }),
      excludedAccounts: ["a"],
    };

    // When
    const decision = decideUnattended(input);

    // Then
    expect(decision.action).toBe(UnattendedAction.Keep);
    expect(decision.reason).toBe(UnattendedReason.ActiveWithinLimit);
  });

  it("given an id that no longer exists in the list, when it decides, then the id is ignored", () => {
    // Given
    const input = { ...balanceInput(exitingA), excludedAccounts: ["ghost"] };

    // When / Then
    expect(decideUnattended(input).to).toBe("b");
  });

  it("given the choose rule, when an account is excluded, then it leaves the ranking with the code in the reason", () => {
    // Given
    const records = [account("a"), account("b")];
    const usage = new Map(
      balanceInput({ active: "a", accounts: { a: { five: 10 }, b: { five: 10 } } }).usage,
    );

    // When
    const choice = chooseAccount({
      folder: "/projects/work/app",
      urgency: Urgency.Background,
      accounts: records,
      usage,
      policy: PROPOSED_POLICY,
      reservations: [],
      now: new Date(NOW),
      userHome: "/home/fake",
      excludedAccounts: ["b"],
    });

    // Then
    expect(choice.ranking.map((entry) => entry.accountId)).toEqual(["a"]);
    expect(choice.excluded[0]).toMatchObject({ accountId: "b" });
    expect(choice.excluded[0]?.reason).toContain("excluded-by-owner");
  });
});

describe("cca account set-auto-swap", () => {
  it("given a registered account, when it is turned off and on, then the answer has the stable shape and auto-modes.json follows", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const registryBefore = await readFile(lab.paths.registryFile, "utf8");
    const off = new AppDriver();
    const on = new AppDriver();

    // When
    await run(lab, ["account", "set-auto-swap", "b", "off", "--json"], off);
    const afterOff = (await readAutoModes(lab.paths)).modes.excludedAccounts;
    await run(lab, ["account", "set-auto-swap", "b", "on", "--json"], on);

    // Then
    expect(JSON.parse(off.printed.join(""))).toEqual({ version: 1, id: "b", autoSwap: false });
    expect(afterOff).toEqual(["b"]);
    expect(JSON.parse(on.printed.join(""))).toEqual({ version: 1, id: "b", autoSwap: true });
    expect((await readAutoModes(lab.paths)).modes.excludedAccounts).toEqual([]);
    // The registry is never touched: an older cca reads it as it always did.
    expect(await readFile(lab.paths.registryFile, "utf8")).toBe(registryBefore);
  });

  it("given the same account turned off twice, when it is read, then it is listed once", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);

    // When
    await run(lab, ["account", "set-auto-swap", "c", "off", "--json"], new AppDriver());
    await run(lab, ["account", "set-auto-swap", "c", "off", "--json"], new AppDriver());

    // Then
    expect((await readAutoModes(lab.paths)).modes.excludedAccounts).toEqual(["c"]);
  });

  it("given an unknown account or a value that is not on or off, when it runs, then the envelope says so and nothing is written", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const unknown = new AppDriver();
    const bad = new AppDriver();

    // When
    await run(lab, ["account", "set-auto-swap", "ghost", "off", "--json"], unknown);
    await run(lab, ["account", "set-auto-swap", "b", "maybe", "--json"], bad);

    // Then
    expect(unknown.error()?.code).toBe("unknown-account");
    expect(bad.error()?.code).toBe("invalid-value");
    expect((await readAutoModes(lab.paths)).found).toBe(false);
  });

  it("given the app mode, when an account is turned off, then no confirmation is asked and the action is logged", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const driver = new AppDriver(() => null);

    // When
    await run(lab, ["account", "set-auto-swap", "b", "off", "--events", "jsonl"], driver);

    // Then
    expect(driver.events()).toEqual(["result"]);
    expect(await readFile(lab.paths.eventsFile, "utf8")).toContain("account-set-auto-swap");
  });
});

describe("the job and the other places honour the exclusion", () => {
  it("given b is excluded and a must leave, when the job runs, then the slot goes to c, and without the exclusion it goes to b", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 5);
    await seedUsage(lab, "c", 40);
    await exclude(lab, "b");

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("c");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision?.rejected).toContainEqual({ accountId: "b", reason: "excluded-by-owner" });
  });

  it("given b is excluded, when auto simulate runs, then the decision rejects b and chooses c", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 5);
    await seedUsage(lab, "c", 40);
    await exclude(lab, "b");
    // A cached reading is what the simulation uses: one real run puts the measurements in the cache without swapping.
    await runCca(lab, commands, ["--recent-window-ms", "0"]);

    // When
    const run = await runCca(lab, commands, ["simulate", "--json"]);

    // Then
    const json = JSON.parse(run.out.join("\n"));
    expect(json.decision.to).toBe("c");
    expect(json.decision.rejected).toContainEqual({ accountId: "b", reason: "excluded-by-owner" });
  });

  it("given b is excluded, when an agent asks for the recommendation and tries to swap there, then b is not recommended and the swap is refused", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedUsage(lab, "a", 95, 40);
    await seedUsage(lab, "b", 5, 10);
    await seedUsage(lab, "c", 30, 30);
    await exclude(lab, "b");
    const tools = createCcaTools({
      paths: lab.paths,
      swapper: lab.swapper({ recentWriteWindowMs: 0 }),
      clock: lab.clock,
      meterRunner: new ForbiddenRunner(),
      claudeCommand: "claude",
      timeZone: "UTC",
      configStore: new AutoConfigStore(lab.paths.autoConfigFile),
      notifier: { send: async () => NotifyChannel.WhatsApp },
      sleep: async () => undefined,
    });
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      tools.find((tool) => tool.name === name)?.run(args);

    // When
    const recommendation = await call("cca_recommend");
    const refused = await call("cca_swap", { to: "b", requestedBy: "test" });

    // Then
    expect(JSON.parse(recommendation?.text ?? "{}").recommended).toBe("c");
    expect(refused?.isError).toBe(true);
    expect(refused?.text).toContain("automatic swapping off");
    expect(await activeId(lab)).toBe("a");
  });
});

describe("what the exclusion does not touch", () => {
  const agedSlot = async (lab: Lab): Promise<void> => {
    const at = new Date(lab.clock.now().getTime() - 60_000);
    await utimes(lab.slotJson, at, at);
    for (const file of await listFiles(lab.paths.labKeychainDir)) {
      await utimes(join(lab.paths.labKeychainDir, file), at, at);
    }
  };

  it("given b is excluded, when the owner swaps to it by hand, then the swap goes through", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await exclude(lab, "b");
    await agedSlot(lab);

    // When
    const report = await swapPatiently(lab.swapper({ recentWriteWindowMs: 0 }), "b", { waitMs: 0 });

    // Then
    expect(report.outcome).toBe("committed");
    expect(await activeId(lab)).toBe("b");
  });

  it("given b is excluded, when the owner starts a priority on it, then the priority takes the slot", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await exclude(lab, "b");
    await agedSlot(lab);
    const driver = new AppDriver();
    const program = new Command("cca").exitOverride();
    registerPriorityCommands(program, {
      platform: "macos",
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
      io: driver.io,
      setExitCode: driver.setExitCode,
      keychainAccount: KEYCHAIN_ACCOUNT,
      clock: lab.clock,
      appInput: driver.input,
      appConfirmTimeoutMs: 60_000,
      commandRunner: commands,
    });

    // When
    await program.parseAsync(["priority", "start", "b", "--for", "01:00", "--events", "jsonl"], {
      from: "user",
    });

    // Then
    expect(await activeId(lab)).toBe("b");
  });
});

describe("cca status --json", () => {
  it("given an excluded account, when the status is read, then every account carries the boolean excludedFromAuto", async () => {
    // Given
    const box = await makeSandbox();
    try {
      const clock = new FakeClock(NOW);
      await seedRegistry(box, [account("a"), account("b")]);
      await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
      await seedUsageBox(box, "a", 10, 10);
      await seedUsageBox(box, "b", 10, 10);
      const before = JSON.parse((await runRegistry(box, clock, ["status", "--json"])).out);
      await updateAutoModes(box.paths, (modes) => ({ ...modes, excludedAccounts: ["b", "ghost"] }));

      // When
      const after = JSON.parse((await runRegistry(box, clock, ["status", "--json"])).out);

      // Then
      expect(before.accounts.map((entry: { excludedFromAuto: boolean }) => entry.excludedFromAuto)).toEqual([
        false,
        false,
      ]);
      expect(
        after.accounts.map((entry: { id: string; excludedFromAuto: boolean }) => [
          entry.id,
          entry.excludedFromAuto,
        ]),
      ).toEqual([
        ["a", false],
        ["b", true],
      ]);
    } finally {
      await box.cleanup();
    }
  });
});

describe("auto-modes.json without the new field", () => {
  it("given a file written before excludedAccounts existed, when it is read, then it is valid and the list is empty", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(lab.paths.autoModesFile, JSON.stringify({ version: 1, notifyOnly: true }));

    // When
    const reading = await readAutoModes(lab.paths);

    // Then
    expect(reading.problem).toBe(false);
    expect(reading.modes).toMatchObject({ notifyOnly: true, excludedAccounts: [] });
  });
});
