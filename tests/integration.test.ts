import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type LauncherCliDeps, registerLauncherCommands } from "../src/cli/launcher-commands.js";
import { AccountSource } from "../src/integration/account-source.js";
import {
  ChoiceService,
  IntegratedAccountDirectory,
  RegistryAccountChooser,
} from "../src/integration/choice-service.js";
import { buildAccountViews, SlotRole } from "../src/integration/slot-model.js";
import { LauncherError } from "../src/launcher/errors.js";
import { createDefaultMeter } from "../src/meter/default-meter.js";
import { RegistryStore } from "../src/registry/store.js";
import { SourceKind, VaultState } from "../src/swap/constants.js";
import { emptyState } from "../src/swap/state-store.js";
import {
  account,
  ForbiddenRunner,
  hashFor,
  runRegistry,
  seedRegistry,
  seedSwapState,
  seedUsage,
} from "./integration-support.js";
import { FakeRunner } from "./launcher-fixtures.js";
import { FakeClock, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

let box: Sandbox;
let clock: FakeClock;
beforeEach(async () => {
  box = await makeSandbox();
  clock = new FakeClock(NOW);
});
afterEach(async () => {
  await box.cleanup();
});

function stateWith(active: string | null, ids: Record<string, "parked" | "active">) {
  return {
    ...emptyState(),
    activeAccountId: active,
    accounts: Object.fromEntries(
      Object.entries(ids).map(([id, state]) => [
        id,
        {
          state: state === "active" ? VaultState.Active : VaultState.Parked,
          accountHash: hashFor(id),
          vaultObsolete: state === "active",
          label: null,
          source: SourceKind.Login,
          sourceFolder: null,
          updatedAt: "2026-12-07T12:00:00.000Z",
        },
      ]),
    ),
  };
}

describe("dynamic slot: account roles", () => {
  it("given the vault with A active and B stored, when it builds the views, then vaulted comes from the vault and each account without a folder has the right role", () => {
    // Given
    const accounts = [
      account("a"),
      account("b"),
      account("folder", { configDir: "/x/folder" }),
      account("stale", { vaulted: true }),
    ];
    // When
    const views = buildAccountViews(accounts, stateWith("a", { a: "active", b: "parked" }));
    // Then
    const byId = Object.fromEntries(views.map((view) => [view.account.id, view]));
    expect(byId.a?.role).toBe(SlotRole.Active);
    expect(byId.a?.runnableNow).toBe(true);
    expect(byId.a?.account.vaulted).toBe(true);
    expect(byId.b?.role).toBe(SlotRole.Parked);
    expect(byId.b?.runnableNow).toBe(false);
    expect(byId.b?.blockedReason).toContain("cca swap b");
    expect(byId.folder?.role).toBe(SlotRole.Folder);
    expect(byId.folder?.account.vaulted).toBe(false);
    expect(byId.stale?.role).toBe(SlotRole.Stale);
    expect(byId.stale?.account.vaulted).toBe(false);
    expect(byId.stale?.blockedReason).toContain("currently belongs to account a");
  });

  it("given the vault with no active account, when it builds the views, then the account without a folder remains the slot's (previous behaviour)", () => {
    // When
    const views = buildAccountViews([account("default")], emptyState());
    // Then
    expect(views[0]?.role).toBe(SlotRole.Assumed);
    expect(views[0]?.runnableNow).toBe(true);
  });
});

describe("cca status with the vault", () => {
  it("given A active and B stored, when it runs status, then it shows who is in the slot and who is stored", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    // When
    const result = await runRegistry(box, clock, ["status"]);
    // Then
    expect(result.code).toBe(0);
    expect(result.out).toContain("Default slot: the active account is now a.");
    expect(result.out).toContain("Stored in the vault: b.");
    expect(result.out).toContain("Active in the default slot now (the vault copy is only a backup).");
    expect(result.out).toContain("Stored in the vault (not in the default slot).");
  });

  it("given the status as JSON, when it reads it, then it carries the slot and the vault state per account, without secrets", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b")]);
    await seedSwapState(box, "b", { a: { state: "parked" }, b: { state: "active" } });
    // When
    const result = await runRegistry(box, clock, ["status", "--json"]);
    // Then
    const report = JSON.parse(result.out);
    expect(report.version).toBe(1);
    expect(report.slot).toEqual({
      activeAccountId: "b",
      activeLabel: "b",
      parkedIds: ["a"],
      vaultOnlyIds: [],
      changedAt: null,
    });
    const byId = Object.fromEntries(report.accounts.map((entry: { id: string }) => [entry.id, entry]));
    expect(byId.a.vault.state).toBe("parked");
    expect(byId.a.inSlot).toBe(false);
    expect(byId.b.inSlot).toBe(true);
  });

  it("given the status with no vault state, when it runs, then the output stays without the vault lines", async () => {
    // Given
    await seedRegistry(box, [account("a", { configDir: "/x/a" })]);
    // When
    const result = await runRegistry(box, clock, ["status"]);
    // Then
    expect(result.out).not.toContain("Default slot");
    expect(result.out).not.toContain("vault");
  });

  it("given a stale registry entry without a folder while the slot belongs to another account, when it runs status --live, then no stored or stale account runs claude", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b"), account("default")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    const requests: unknown[] = [];
    const fake = {
      run: async (request: unknown) => {
        requests.push(request);
        return "Current session: 40% used · resets Dec 7 at 6:00pm (UTC)";
      },
    };
    // When
    const result = await runRegistry(box, clock, ["status", "--live"], fake);
    // Then
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(result.out).toContain("currently belongs to account a");
  });

  it("given an account imported into the vault, when it lists the accounts, then the JSON vaulted is the vault's, not the file's", async () => {
    // Given
    await seedRegistry(box, [account("a", { vaulted: false }), account("b", { vaulted: true })]);
    await seedSwapState(box, "a", { a: { state: "active" } });
    // When
    const result = await runRegistry(box, clock, ["accounts", "list", "--json"]);
    // Then
    const listed = JSON.parse(result.out).accounts as { id: string; vaulted: boolean }[];
    expect(listed.find((entry) => entry.id === "a")?.vaulted).toBe(true);
    expect(listed.find((entry) => entry.id === "b")?.vaulted).toBe(false);
    const onDisk = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    expect(onDisk.accounts.find((entry: { id: string }) => entry.id === "b").vaulted).toBe(true);
  });
});

describe("cca choose and cca run --auto with the vault", () => {
  it("given A in the slot (80%), B stored (10%) and C with a folder (50%), when it chooses, then it only considers the ones that open now and explains B", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b"), account("c", { configDir: "/x/c" })]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    await seedUsage(box, "a", 80);
    await seedUsage(box, "b", 10);
    await seedUsage(box, "c", 50);
    // When
    const result = await runRegistry(box, clock, ["choose", join(box.userHome, "project"), "--json"]);
    // Then
    const choice = JSON.parse(result.out);
    expect(choice.accountId).toBe("c");
    expect(choice.ranking.map((entry: { accountId: string }) => entry.accountId)).toEqual(["c", "a"]);
    const excluded = Object.fromEntries(
      choice.excluded.map((entry: { accountId: string; reason: string }) => [entry.accountId, entry.reason]),
    );
    expect(excluded.b).toContain("cca swap b");
  });

  function launcherHarness(): {
    service: ChoiceService;
    source: AccountSource;
    deps: LauncherCliDeps;
    runner: FakeRunner;
    out: () => string;
  } {
    const source = new AccountSource(box.paths);
    const service = new ChoiceService({
      paths: box.paths,
      clock,
      source,
      meter: createDefaultMeter({
        paths: box.paths,
        clock,
        runner: new ForbiddenRunner(),
        claudeCommand: "claude",
        timeZone: "UTC",
        limitGuardDir: join(box.userHome, "no-limit-guard"),
      }),
      timeZone: "UTC",
    });
    const runner = new FakeRunner(0);
    let stderr = "";
    const deps: LauncherCliDeps = {
      platform: "macos",
      directory: new IntegratedAccountDirectory(source),
      chooser: new RegistryAccountChooser(service, false),
      runner,
      confirm: async () => true,
      baseEnv: { PATH: "/usr/bin" },
      userHome: box.userHome,
      cwd: box.root,
      interactive: false,
      stdout: () => {},
      stderr: (text) => {
        stderr += text;
      },
      setExitCode: () => {},
    };
    return { service, source, deps, runner, out: () => stderr };
  }

  it("given B with more headroom but stored, when it runs run --auto, then it opens the account with its own folder using its CLAUDE_CONFIG_DIR", async () => {
    // Given
    await seedRegistry(box, [account("b"), account("c", { configDir: "/x/c" })]);
    await seedSwapState(box, "a", { b: { state: "parked" } });
    await seedUsage(box, "b", 5);
    await seedUsage(box, "c", 60);
    const harness = launcherHarness();
    const program = new Command().exitOverride();
    registerLauncherCommands(program, harness.deps);
    // When
    await program.parseAsync(["node", "cca", "run", "--auto", "--", "env"]);
    // Then
    expect(harness.runner.requests).toHaveLength(1);
    expect(harness.runner.requests[0]?.env.CLAUDE_CONFIG_DIR).toBe("/x/c");
    expect(harness.out()).toContain("chosen automatically");
  });

  it("given A active in the slot, when it runs run --auto, then it opens without CLAUDE_CONFIG_DIR (default slot)", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    await seedUsage(box, "a", 20);
    const harness = launcherHarness();
    const program = new Command().exitOverride();
    registerLauncherCommands(program, harness.deps);
    // When
    await program.parseAsync(["node", "cca", "run", "--auto", "--quiet", "--", "env"]);
    // Then
    expect(harness.runner.requests[0]?.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("given the stored account requested by id, when it runs run --account, then it refuses with the instruction to swap the slot and runs nothing", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    const harness = launcherHarness();
    // When
    const attempt = new IntegratedAccountDirectory(harness.source).get("b");
    // Then
    await expect(attempt).rejects.toBeInstanceOf(LauncherError);
    await expect(attempt).rejects.toThrow(/cca swap b/);
    expect(harness.runner.requests).toHaveLength(0);
  });

  it("given an id that does not exist, when it queries the directory, then it returns undefined", async () => {
    // Given
    await seedRegistry(box, [account("a")]);
    // When / Then
    expect(await new IntegratedAccountDirectory(new AccountSource(box.paths)).get("zzz")).toBeUndefined();
  });
});

describe("policy init and accounts set-class", () => {
  it("given there is no policy.json, when it runs policy init, then it writes the default proposal in mode 0600", async () => {
    // When
    const result = await runRegistry(box, clock, ["policy", "init"]);
    // Then
    expect(result.code).toBe(0);
    const written = JSON.parse(await readFile(box.paths.policyFile, "utf8"));
    expect(written.folderRules.map((rule: { glob: string }) => rule.glob)).toEqual(["**/work/**"]);
    expect((await stat(box.paths.policyFile)).mode & 0o777).toBe(0o600);
    const shown = await runRegistry(box, clock, ["policy", "show"]);
    expect(shown.out).toContain("Policy in effect (policy.json)");
  });

  it("given an existing policy.json, when it runs policy init without --force, then it refuses and does not change the file; with --force it overwrites", async () => {
    // Given
    await runRegistry(box, clock, ["policy", "init"]);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      box.paths.policyFile,
      '{"version":1,"defaultAllowed":{"classes":[],"ids":["x"]},"folderRules":[]}',
    );
    // When
    const refused = await runRegistry(box, clock, ["policy", "init"]);
    const afterRefusal = await readFile(box.paths.policyFile, "utf8");
    const forced = await runRegistry(box, clock, ["policy", "init", "--force"]);
    // Then
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--force");
    expect(afterRefusal).toContain('"ids":["x"]');
    expect(forced.code).toBe(0);
    expect(await readFile(box.paths.policyFile, "utf8")).toContain("**/work/**");
  });

  it("given a work account, when it runs set-class personal, then the class changes in the registry and the policy starts refusing the work folder", async () => {
    // Given
    await seedRegistry(box, [account("a", { class: "work" })]);
    await runRegistry(box, clock, ["policy", "init"]);
    const folder = join(box.userHome, "work", "app");
    // When
    const before = await runRegistry(box, clock, ["policy", "check", folder, "a"]);
    const changed = await runRegistry(box, clock, ["accounts", "set-class", "a", "personal"]);
    const after = await runRegistry(box, clock, ["policy", "check", folder, "a"]);
    // Then
    expect(before.out).toContain("Allowed");
    expect(changed.out).toContain("personal");
    expect(after.out).toContain("Not allowed");
    expect((await new RegistryStore(box.paths.registryFile).load()).accounts[0]?.class).toBe("personal");
  });

  it("given an invalid class or an unknown account, when it runs set-class, then it refuses without writing", async () => {
    // Given
    await seedRegistry(box, [account("a")]);
    // When
    const invalidClass = await runRegistry(box, clock, ["accounts", "set-class", "a", "boss"]);
    const unknown = await runRegistry(box, clock, ["accounts", "set-class", "zzz", "work"]);
    // Then
    expect(invalidClass.code).toBe(1);
    expect(invalidClass.err).toContain("work");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("Unknown account");
  });

  it("given set-class on a vault account, when it writes, then the registry does not gain the derived vaulted", async () => {
    // Given
    await seedRegistry(box, [account("a", { vaulted: false })]);
    await seedSwapState(box, "a", { a: { state: "active" } });
    // When
    await runRegistry(box, clock, ["accounts", "set-class", "a", "personal"]);
    // Then
    const onDisk = JSON.parse(await readFile(box.paths.registryFile, "utf8"));
    expect(onDisk.accounts[0].vaulted).toBe(false);
  });
});

describe("discover with the dynamic slot", () => {
  it("given A active in the vault and the slot holding the same account, when discover --default-slot --save runs, then it does not create 'default'", async () => {
    // Given
    const { writeClaudeJson, OAUTH_A } = await import("./registry-support.js");
    await writeClaudeJson(box.userHome, OAUTH_A);
    const hashOfA = (await import("../src/registry/account-identity.js")).hashAccountUuid(OAUTH_A.uuid);
    await seedRegistry(box, [account("a", { accountHash: hashOfA })]);
    await seedSwapState(box, "a", { a: { state: "active" } });
    // When
    const result = await runRegistry(box, clock, ["discover", "--default-slot", "--save"]);
    // Then
    expect(result.code).toBe(0);
    expect(result.out).toContain("which is already registered");
    const ids = (await new RegistryStore(box.paths.registryFile).load()).accounts.map((entry) => entry.id);
    expect(ids).toEqual(["a"]);
  });
});
