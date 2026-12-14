import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutoConfigStore } from "../src/auto/auto-config.js";
import { identityAlertKey, identityAlertText } from "../src/auto/identity-alert.js";
import { AccountSource } from "../src/integration/account-source.js";
import { buildAccountViews, detectIdentityIssues } from "../src/integration/slot-model.js";
import { createCcaTools } from "../src/mcp/cca-tools.js";
import { hashAccountUuid } from "../src/registry/account-identity.js";
import { RegistryStore } from "../src/registry/store.js";
import { emptyState } from "../src/swap/state-store.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage as seedLabUsage,
  setup,
  UNATTENDED,
  WA_PATH,
  WORK_A_B_PERSONAL_C,
} from "./auto-unattended-support.js";
import {
  account,
  ForbiddenRunner,
  runRegistry,
  seedRegistry,
  seedSwapState,
  seedUsage,
} from "./integration-support.js";
import {
  FakeClock,
  makeSandbox,
  NOW,
  OAUTH_A,
  OAUTH_B,
  OAUTH_C,
  PLANTED,
  type Sandbox,
  writeClaudeJson,
} from "./registry-support.js";
import type { Lab } from "./swap-helpers.js";

const hashA = hashAccountUuid(OAUTH_A.uuid);
const hashB = hashAccountUuid(OAUTH_B.uuid);
const hashC = hashAccountUuid(OAUTH_C.uuid);

describe("detectIdentityIssues", () => {
  const registered = [
    account("a", { configDir: "/x/a", accountHash: hashA }),
    account("p", { configDir: "/x/p", accountHash: hashC }),
    account("q", { configDir: "/x/q", accountHash: hashB }),
  ];

  it("given a folder that still holds its registered identity, when detecting, then nothing is flagged", () => {
    // Given / When
    const issues = detectIdentityIssues(registered, new Map([["p", hashC]]));

    // Then
    expect(issues.size).toBe(0);
  });

  it("given a folder logged in as a registered account, when detecting, then it is a duplicate of that account", () => {
    // When
    const issues = detectIdentityIssues(registered, new Map([["p", hashA]]));

    // Then
    expect(issues.get("p")).toEqual({
      kind: "duplicate",
      otherAccountId: "a",
      reason: "folder is logged in as account a (duplicate)",
    });
  });

  it("given a folder logged in as an account nobody registered, when detecting, then it is changed", () => {
    // When
    const issues = detectIdentityIssues(registered, new Map([["p", "abcdef"]]));

    // Then
    expect(issues.get("p")?.kind).toBe("changed");
  });

  it("given two folders that now hold the same new identity, when detecting, then each is a duplicate of the other", () => {
    // When
    const issues = detectIdentityIssues(
      registered,
      new Map([
        ["p", "abcdef"],
        ["q", "abcdef"],
      ]),
    );

    // Then
    expect(issues.get("p")).toMatchObject({ kind: "duplicate", otherAccountId: "q" });
    expect(issues.get("q")).toMatchObject({ kind: "duplicate", otherAccountId: "p" });
  });

  it("given a flagged view, when building the views, then it is not runnable and says why", () => {
    // When
    const [view] = buildAccountViews(
      [registered[1] as (typeof registered)[number]],
      emptyState(),
      detectIdentityIssues(registered, new Map([["p", hashA]])),
    );

    // Then
    expect(view?.runnableNow).toBe(false);
    expect(view?.blockedReason).toBe("folder is logged in as account a (duplicate)");
  });
});

describe("AccountSource: the live identity of the folders", () => {
  let box: Sandbox;
  beforeEach(async () => {
    box = await makeSandbox();
    await seedRegistry(box, [
      account("a", { configDir: null, accountHash: hashA }),
      account("p", { configDir: box.folder("p"), accountHash: hashC, class: "personal" }),
    ]);
  });
  afterEach(async () => {
    await box.cleanup();
  });

  async function issueOfP() {
    const { views } = await new AccountSource(box.paths).load();
    return views.find((view) => view.account.id === "p")?.identityIssue ?? null;
  }

  it("given the folder logged in as the default account, when loading, then it is a duplicate; and fixing the login clears it on the next load", async () => {
    // Given
    await writeClaudeJson(box.folder("p"), OAUTH_A);

    // When
    const wrong = await issueOfP();
    await writeClaudeJson(box.folder("p"), OAUTH_C);
    const fixed = await issueOfP();

    // Then
    expect(wrong).toMatchObject({ kind: "duplicate", otherAccountId: "a" });
    expect(fixed).toBeNull();
  });

  it("given the folder logged in as an unregistered account, when loading, then it is changed and the reason carries no e-mail", async () => {
    // Given
    await writeClaudeJson(box.folder("p"), OAUTH_B);

    // When
    const issue = await issueOfP();

    // Then
    expect(issue?.kind).toBe("changed");
    expect(JSON.stringify(issue)).not.toContain(PLANTED.emailB);
  });

  it("given a folder without login or with a broken file, when loading, then it is not flagged", async () => {
    // Given
    await writeClaudeJson(box.folder("p"), null);
    const withoutLogin = await issueOfP();
    await writeFile(join(box.folder("p"), ".claude.json"), "{not json", "utf8");

    // When
    const broken = await issueOfP();

    // Then
    expect(withoutLogin).toBeNull();
    expect(broken).toBeNull();
  });
});

describe("cca status: a folder logged in as the wrong account", () => {
  it("given a duplicated folder, when reading the status, then it is identity-mismatch with the reason, text and json", async () => {
    // Given
    const box = await makeSandbox();
    try {
      const clock = new FakeClock(NOW);
      await seedRegistry(box, [
        account("a", { configDir: null, accountHash: hashA }),
        account("p", { configDir: box.folder("p"), accountHash: hashC, class: "personal" }),
      ]);
      await seedSwapState(box, "a", { a: { state: "active" } });
      await writeClaudeJson(box.folder("p"), OAUTH_A);
      await seedUsage(box, "a", 10, 10);
      await seedUsage(box, "p", 0, 0);

      // When
      const json = JSON.parse((await runRegistry(box, clock, ["status", "--json"])).out);
      const text = (await runRegistry(box, clock, ["status"])).out;

      // Then
      const entry = json.accounts.find((candidate: { id: string }) => candidate.id === "p");
      expect(json.version).toBe(1);
      expect(entry.state).toBe("identity-mismatch");
      expect(entry.identityIssue).toEqual({
        kind: "duplicate",
        otherAccountId: "a",
        reason: "folder is logged in as account a (duplicate)",
      });
      expect(entry.usage.measured).toBe(false);
      expect(
        json.accounts.find((candidate: { id: string }) => candidate.id === "a").identityIssue,
      ).toBeNull();
      expect(text).toContain("Not eligible: folder is logged in as account a (duplicate)");
    } finally {
      await box.cleanup();
    }
  });
});

/** Points the personal account's folder at a `.claude.json` that holds the identity of `asAccount`. */
async function loginFolderAs(lab: Lab, folder: string, asAccount: string | null): Promise<void> {
  await mkdir(folder, { recursive: true });
  const oauthAccount = asAccount === null ? null : lab.accounts[asAccount]?.oauthAccount;
  await writeFile(join(folder, ".claude.json"), JSON.stringify(oauthAccount ? { oauthAccount } : {}));
}

async function giveFolder(lab: Lab, id: string): Promise<string> {
  const folder = join(lab.root, `folder-${id}`);
  const store = new RegistryStore(lab.paths.registryFile);
  const file = await store.load();
  await store.save(
    file.accounts.map((record) => (record.id === id ? { ...record, configDir: folder } : record)),
  );
  return folder;
}

describe("auto: a folder logged in as the wrong account is never a destination", () => {
  it("given the active account over the threshold and a duplicated folder with plenty of room, when it runs, then it does not swap to it and records the rejection", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedLabUsage(lab, "a", 95, 40);
    await seedLabUsage(lab, "c", 0, 0);
    await loginFolderAs(lab, await giveFolder(lab, "c"), "a");

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).filter((event) => event.type === "auto.decision").at(-1);
    expect(JSON.stringify(decision)).toContain("identity-mismatch");
  });

  it("given the same situation and another account with room, when it runs, then it swaps to the other one", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedLabUsage(lab, "a", 95, 40);
    await seedLabUsage(lab, "b", 20, 10);
    await seedLabUsage(lab, "c", 0, 0);
    await loginFolderAs(lab, await giveFolder(lab, "c"), "a");

    // When
    await runCca(lab, commands, UNATTENDED);

    // Then
    expect(await activeId(lab)).toBe("b");
  });
});

describe("mcp: a folder logged in as the wrong account", () => {
  it("given a duplicated folder with room, when asking for the status and the recommendation, then it is listed, ineligible and never recommended", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    await seedLabUsage(lab, "a", 95, 40);
    await seedLabUsage(lab, "c", 0, 0);
    await loginFolderAs(lab, await giveFolder(lab, "c"), "a");
    const tools = createCcaTools({
      paths: lab.paths,
      swapper: lab.swapper({ recentWriteWindowMs: 0 }),
      clock: lab.clock,
      meterRunner: new ForbiddenRunner(),
      claudeCommand: "claude",
      timeZone: "UTC",
      configStore: new AutoConfigStore(lab.paths.autoConfigFile),
      notifier: { send: async () => "whatsapp" },
      sleep: async () => undefined,
    });
    const call = async (name: string) =>
      JSON.parse((await tools.find((tool) => tool.name === name)?.run({}))?.text ?? "{}");

    // When
    const status = await call("cca_status");
    const recommendation = await call("cca_recommend");

    // Then
    const c = status.accounts.find((entry: { id: string }) => entry.id === "c");
    expect(c.ineligibleReason).toBe("folder is logged in as account a (duplicate)");
    expect(c.identityIssue).toMatchObject({ kind: "duplicate", otherAccountId: "a" });
    expect(recommendation.recommended).not.toBe("c");
  });
});

describe("auto: the owner is told once", () => {
  async function ownerMessages(commands: FakeCommands): Promise<string[]> {
    return commands.calls
      .filter((call) => call.command === WA_PATH && call.input !== undefined)
      .map((call) => call.input ?? "")
      .filter((text) => text.startsWith("cca: ") && text.includes("folder"));
  }

  it("given a folder logged in as the wrong account, when it runs repeatedly, then one message goes out; after the fix one 'accepted again'; a new mistake alerts again", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedLabUsage(lab, "a", 10, 10);
    const folder = await giveFolder(lab, "c");
    await loginFolderAs(lab, folder, "a");

    // When
    for (let index = 0; index < 3; index += 1) await runCca(lab, commands, UNATTENDED);
    const afterMistake = await ownerMessages(commands);
    await loginFolderAs(lab, folder, "c");
    for (let index = 0; index < 2; index += 1) await runCca(lab, commands, UNATTENDED);
    const afterFix = await ownerMessages(commands);
    await loginFolderAs(lab, folder, "a");
    await runCca(lab, commands, UNATTENDED);
    const afterAgain = await ownerMessages(commands);

    // Then
    expect(afterMistake).toHaveLength(1);
    expect(afterMistake[0]).toContain("logged in as account a (duplicate)");
    expect(afterMistake[0]).not.toMatch(/@/);
    expect(afterFix).toHaveLength(2);
    expect(afterFix[1]).toContain("accepted for the automatic swap");
    expect(afterAgain).toHaveLength(3);
    const state = JSON.parse(await readFile(lab.paths.autoStateFile, "utf8"));
    expect(state.identityAlertKey).toBe("identity:c:duplicate:a");
  });

  it("given no problem, when building the key and text, then there is no key", () => {
    // When
    const views = buildAccountViews([account("a")], emptyState());

    // Then
    expect(identityAlertKey(views)).toBeNull();
    expect(identityAlertText(views)).toContain("cca:");
  });
});
