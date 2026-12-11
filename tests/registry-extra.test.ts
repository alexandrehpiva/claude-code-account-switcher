import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { UsageSample } from "../src/core/types.js";
import { SlotRole } from "../src/integration/slot-model.js";
import { MeterOrigin, type MeterReading } from "../src/meter/usage-meter.js";
import { classifyOrganization, hashAccountUuid, maskEmail } from "../src/registry/account-identity.js";
import {
  candidatesFromAssistantConfig,
  DiscoveryStatus,
  discoverAccounts,
  mergeDiscovered,
  parseOauthIdentity,
  recordFromIdentity,
} from "../src/registry/discover.js";
import { ReservationConflictError, ReservationStore } from "../src/registry/reservations.js";
import { buildStatusReport, renderStatusHuman } from "../src/registry/status-report.js";
import { RegistryError, RegistryStore } from "../src/registry/store.js";
import { registerVaultAccount, VaultRegistration } from "../src/registry/vault-registration.js";
import {
  FakeClock,
  makeAccount,
  makeSandbox,
  NOW,
  type Sandbox,
  writeClaudeJson,
} from "./registry-support.js";

let box: Sandbox;
beforeEach(async () => {
  box = await makeSandbox();
  await mkdir(box.home, { recursive: true });
});
afterEach(async () => {
  await box.cleanup();
});

const IDENTITY = {
  accountUuid: "00000000-aaaa-4000-8000-000000000001",
  emailAddress: "user@example.com",
  organizationName: "Example Org",
  organizationType: "claude_team",
  hasExtraUsageEnabled: true,
};

describe("registry: account identity", () => {
  it("given emails, when masking, then only the first letter and domain remain; malformed ones yield null", () => {
    expect(maskEmail("user@example.com")).toBe("u***@example.com");
    expect(maskEmail("nodomain")).toBeNull();
    expect(maskEmail("@example.com")).toBeNull();
    expect(maskEmail("user@")).toBeNull();
  });

  it("given an uuid, when hashing, then the hash is short and stable", () => {
    expect(hashAccountUuid("x")).toBe(hashAccountUuid("x"));
    expect(hashAccountUuid("x")).toMatch(/^[0-9a-f]+$/);
    expect(hashAccountUuid("x")).not.toBe(hashAccountUuid("y"));
  });

  it("given organization types, when classifying, then null and unknown fall back to personal", () => {
    expect(classifyOrganization(null)).toBe("personal");
    expect(classifyOrganization("claude_team")).toBe("work");
    expect(classifyOrganization("something_else")).toBe("personal");
  });
});

describe("registry: discover (extra paths)", () => {
  it("given the default slot and a duplicate folder name, when discovering, then ids are derived and made unique", async () => {
    // Given
    await writeClaudeJson(box.userHome, {
      uuid: "11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      email: "a@example.com",
      orgName: "Org",
      orgType: "claude_team",
    });
    const one = join(box.root, "One Account!");
    const two = join(box.root, "other", "One Account!");
    await writeClaudeJson(one, {
      uuid: "22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      email: "b@example.com",
      orgName: "Org",
      orgType: "claude_team",
    });
    await writeClaudeJson(two, {
      uuid: "33333333-cccc-4ccc-8ccc-cccccccccccc",
      email: "c@example.com",
      orgName: "Org",
      orgType: "claude_team",
    });
    const symbols = join(box.root, "!!!");
    await writeClaudeJson(symbols, {
      uuid: "44444444-dddd-4ddd-8ddd-dddddddddddd",
      email: "d@example.com",
      orgName: "Org",
      orgType: "claude_team",
    });

    // When
    const entries = await discoverAccounts(
      [{ configDir: null }, { configDir: one }, { configDir: two }, { configDir: symbols }],
      { userHome: box.userHome },
    );

    // Then
    expect(entries.map((entry) => entry.account?.id)).toEqual([
      "default",
      "one-account",
      "one-account-2",
      "account",
    ]);
  });

  it("given a missing folder, an invalid JSON file and a non-readable path, when discovering, then statuses are no-login and unreadable", async () => {
    // Given
    const broken = join(box.root, "broken");
    await mkdir(broken, { recursive: true });
    await writeFile(join(broken, ".claude.json"), "{nope");
    const asDir = join(box.root, "asdir");
    await mkdir(join(asDir, ".claude.json"), { recursive: true });
    const noObject = join(box.root, "noobject");
    await mkdir(noObject, { recursive: true });
    await writeFile(join(noObject, ".claude.json"), "[]");
    const badIdentity = join(box.root, "badidentity");
    await mkdir(badIdentity, { recursive: true });
    await writeFile(join(badIdentity, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "" } }));

    // When
    const entries = await discoverAccounts(
      [
        { configDir: join(box.root, "missing") },
        { configDir: broken },
        { configDir: asDir },
        { configDir: noObject },
        { configDir: badIdentity },
      ],
      { userHome: box.userHome },
    );

    // Then
    expect(entries.map((entry) => entry.status)).toEqual([
      DiscoveryStatus.NoLogin,
      DiscoveryStatus.Unreadable,
      DiscoveryStatus.Unreadable,
      DiscoveryStatus.NoLogin,
      DiscoveryStatus.NoLogin,
    ]);
  });

  it("given identities, when parsing and building records, then no UUID or full email is kept and fields default to null", () => {
    // When
    const full = recordFromIdentity("a", "A", "/srv/a", parseOauthIdentity(IDENTITY) ?? { accountUuid: "x" });
    const bare = recordFromIdentity(
      "b",
      "B",
      null,
      parseOauthIdentity({ accountUuid: "u" }) ?? { accountUuid: "x" },
    );

    // Then
    expect(parseOauthIdentity({})).toBeUndefined();
    expect(JSON.stringify(full)).not.toContain("user@example.com");
    expect(JSON.stringify(full)).not.toContain(IDENTITY.accountUuid);
    expect(full).toMatchObject({
      emailMasked: "u***@example.com",
      class: "work",
      hasExtraUsage: true,
      configDir: "/srv/a",
    });
    expect(bare).toMatchObject({
      configDir: null,
      emailMasked: null,
      orgName: null,
      orgType: null,
      hasExtraUsage: null,
      class: "personal",
    });
  });

  it("given existing accounts and discovered ones, when merging, then known folders only refresh identity, new ones are added with unique ids and no-login entries are skipped", async () => {
    // Given
    const known = makeAccount({
      id: "mine",
      label: "My label",
      configDir: "/srv/known",
      class: "personal",
      plan: "max",
    });
    const refreshed = recordFromIdentity("known", "known", "/srv/known", IDENTITY);
    const fresh = recordFromIdentity("mine", "mine", "/srv/new", IDENTITY);

    // When
    const result = mergeDiscovered(
      [known],
      [
        { candidate: { configDir: "/srv/known" }, status: DiscoveryStatus.LoggedIn, account: refreshed },
        { candidate: { configDir: "/srv/new" }, status: DiscoveryStatus.LoggedIn, account: fresh },
        { candidate: { configDir: "/srv/none" }, status: DiscoveryStatus.NoLogin },
      ],
    );

    // Then
    expect(result.updated).toEqual(["mine"]);
    expect(result.added).toEqual(["mine-2"]);
    expect(result.accounts[0]).toMatchObject({
      id: "mine",
      label: "My label",
      class: "personal",
      plan: "max",
      orgName: "Example Org",
    });
    expect(result.accounts[1]).toMatchObject({ id: "mine-2", label: "mine-2" });
  });

  it("given an assistant config, when reading candidates, then only claude-cli backends are listed; a wrong shape is refused", async () => {
    // Given
    const file = join(box.root, "assistant.json");
    await writeFile(
      file,
      JSON.stringify({
        assistant: {
          backends: [
            { id: "a", configDir: "/srv/a" },
            { id: "b", kind: "other", configDir: "/srv/b" },
            { id: "c", kind: "claude-cli" },
          ],
        },
      }),
    );
    const wrong = join(box.root, "wrong.json");
    await writeFile(wrong, JSON.stringify({ assistant: {} }));

    // When / Then
    expect(await candidatesFromAssistantConfig(file)).toEqual([
      { id: "a", configDir: "/srv/a" },
      { id: "c", configDir: null },
    ]);
    await expect(candidatesFromAssistantConfig(wrong)).rejects.toThrow(/assistant.backends/);
  });
});

describe("registry: store and vault registration", () => {
  it("given a wrongly shaped file, when loading, then the error names the first fields and (root) for a bare value", async () => {
    // Given
    await writeFile(box.paths.registryFile, "5");

    // When / Then
    await expect(new RegistryStore(box.paths.registryFile).load()).rejects.toThrow(/\(root\)/);
    await writeFile(box.paths.registryFile, "{broken");
    await expect(new RegistryStore(box.paths.registryFile).load()).rejects.toBeInstanceOf(RegistryError);
  });

  it("given a vault account, when registering twice and with an unreadable identity, then it is added, updated and skipped", async () => {
    // Given
    const store = new RegistryStore(box.paths.registryFile);

    // When
    const added = await registerVaultAccount(store, { id: "v", label: null, oauthAccount: IDENTITY });
    const updated = await registerVaultAccount(store, {
      id: "v",
      label: "Renamed",
      oauthAccount: { ...IDENTITY, organizationName: "New Org" },
    });
    const skipped = await registerVaultAccount(store, {
      id: "w",
      label: null,
      oauthAccount: { nothing: true },
    });

    // Then
    expect([added, updated, skipped]).toEqual([
      VaultRegistration.Added,
      VaultRegistration.Updated,
      VaultRegistration.Skipped,
    ]);
    const accounts = (await store.load()).accounts;
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({ id: "v", label: "v", orgName: "New Org", configDir: null });
  });
});

describe("registry: reservations (extra paths)", () => {
  it("given a reservation of another holder, when releasing as a different holder, then it conflicts; as the owner or without a holder it releases", async () => {
    // Given
    const clock = new FakeClock(NOW);
    const store = new ReservationStore(box.paths.reservationsFile, clock);
    await store.reserve({ accountId: "a", holder: "launcher", reason: "r", ttlMs: 60_000 });

    // When / Then
    await expect(store.release("a", "agent")).rejects.toBeInstanceOf(ReservationConflictError);
    expect(await store.release("a", "launcher")).toBe(true);
    await store.reserve({ accountId: "a", holder: "launcher", reason: "r", ttlMs: 60_000 });
    expect(await store.release("a")).toBe(true);
  });

  it("given nothing reserved but an expired entry, when releasing, then it returns false and the expired entry is dropped", async () => {
    // Given
    const clock = new FakeClock(NOW);
    const store = new ReservationStore(box.paths.reservationsFile, clock);
    await store.reserve({ accountId: "old", holder: "launcher", reason: "r", ttlMs: 1_000 });
    clock.advance(5_000);

    // When
    const released = await store.release("other");

    // Then
    expect(released).toBe(false);
    expect(await store.list()).toEqual([]);
  });

  it("given a corrupted or wrongly shaped file, when listing, then it refuses and leaves the file", async () => {
    // Given
    const store = new ReservationStore(box.paths.reservationsFile, new FakeClock(NOW));
    await writeFile(box.paths.reservationsFile, "{broken");

    // When / Then
    await expect(store.list()).rejects.toThrow(/not valid JSON/);
    await writeFile(box.paths.reservationsFile, JSON.stringify({ version: 3 }));
    await expect(store.list()).rejects.toThrow(/unexpected format/);
  });
});

function sample(overrides: Partial<UsageSample> = {}): UsageSample {
  return {
    accountId: "a",
    measuredAt: NOW.toISOString(),
    source: "usage-command",
    fiveHourPercent: null,
    fiveHourResetsAt: null,
    weeklyPercent: null,
    weeklyResetsAt: null,
    blocked: false,
    ...overrides,
  };
}

function reading(
  accountId: string,
  measured: boolean,
  overrides: Partial<UsageSample> = {},
  failures: string[] = [],
): MeterReading {
  return {
    accountId,
    measured,
    origin: measured ? MeterOrigin.Source : MeterOrigin.None,
    failures,
    sample: sample({ accountId, ...overrides }),
  };
}

describe("registry: status report rendering", () => {
  const inOneHour = new Date(NOW.getTime() + 3_600_000).toISOString();
  const inTwoDays = new Date(NOW.getTime() + 2 * 86_400_000).toISOString();

  it("given no accounts, when rendering, then it points to discover", () => {
    const report = buildStatusReport({ accounts: [], readings: [], reservations: [], now: NOW, live: false });
    expect(renderStatusHuman(report)).toContain("cca discover --save");
  });

  it("given accounts in every state, when rendering, then each state has its own wording", () => {
    // Given
    const accounts = [
      makeAccount({ id: "ok", accountHash: "h1", orgName: "Org", emailMasked: "u***@example.com" }),
      makeAccount({ id: "blocked", accountHash: "h2", class: "personal" }),
      makeAccount({ id: "blocked-forever", accountHash: "h3" }),
      makeAccount({ id: "unmeasured", accountHash: "h4" }),
      makeAccount({ id: "failed", accountHash: "h5" }),
      makeAccount({ id: "nologin", accountHash: null }),
      makeAccount({ id: "twin", accountHash: "h1" }),
    ];
    const readings = [
      reading("ok", true, {
        fiveHourPercent: 30,
        fiveHourResetsAt: inOneHour,
        weeklyPercent: 10,
        weeklyResetsAt: inTwoDays,
      }),
      reading("blocked", true, { fiveHourPercent: 100, fiveHourResetsAt: inOneHour }),
      reading("blocked-forever", true, { blocked: true }),
      reading("unmeasured", false),
      reading("failed", false, {}, ["usage-command"]),
      reading("twin", true, { weeklyPercent: 5 }),
    ];
    const reservations = [{ accountId: "ok", holder: "launcher", reason: "r", expiresAt: inOneHour }];

    // When
    const text = renderStatusHuman(
      buildStatusReport({ accounts, readings, reservations, now: NOW, live: false }),
    );

    // Then
    expect(text).toContain("Claude Code accounts: 7 (6 real accounts)");
    expect(text).toContain("ok · Org · work · u***@example.com");
    expect(text).toContain("Headroom: 70%. 5 h window: 30% used, resets 2026-12-07 16:00 UTC.");
    expect(text).toContain("Week: 10% used, resets 2026-12-09 15:00 UTC.");
    expect(text).toContain("blocked · personal");
    expect(text).toContain("Blocked until 2026-12-07 16:00 UTC.");
    expect(text).toContain("Blocked, with no known time of return.");
    expect(text).toContain("Usage not measured right now.");
    expect(text).toContain("To measure now, run `cca status --live`.");
    expect(text).toContain("Source failed (usage-command).");
    expect(text).toContain("Not logged in in this folder.");
    expect(text).toContain("Reserved by launcher until 2026-12-07 16:00 UTC.");
    expect(text).toContain("Note: ok, twin are the same real account (h1); they count once.");
    expect(text.match(/To measure now/g)).toHaveLength(1);
  });

  it("given slot and vault information, when rendering, then it describes the slot, vault, roles and reasons", () => {
    // Given
    const activeAccount = makeAccount({ id: "active", configDir: null, accountHash: "h1" });
    const parkedAccount = makeAccount({ id: "parked", configDir: null, accountHash: "h2" });
    const staleAccount = makeAccount({ id: "stale", configDir: null, accountHash: "h3" });
    const otherAccount = makeAccount({ id: "other", configDir: null, accountHash: "h4" });
    const accounts = [activeAccount, parkedAccount, staleAccount, otherAccount];
    const views = [
      {
        account: activeAccount,
        role: SlotRole.Active,
        inSlot: true,
        vault: { state: "active" as const, copyObsolete: true },
        runnableNow: true,
        identityIssue: null,
        blockedReason: null,
      },
      {
        account: parkedAccount,
        role: SlotRole.Parked,
        inSlot: false,
        vault: { state: "parked" as const, copyObsolete: false },
        runnableNow: false,
        identityIssue: null,
        blockedReason: "swap first",
      },
      {
        account: staleAccount,
        role: SlotRole.Stale,
        inSlot: false,
        vault: null,
        runnableNow: false,
        identityIssue: null,
        blockedReason: "stale entry",
      },
      {
        account: otherAccount,
        role: SlotRole.Folder,
        inSlot: false,
        vault: { state: "parked" as const, copyObsolete: false },
        runnableNow: true,
        identityIssue: null,
        blockedReason: null,
      },
    ];
    const withSlot = (slot: {
      activeAccountId: string | null;
      activeLabel: string | null;
      parkedIds: string[];
      vaultOnlyIds: string[];
      changedAt?: string | null;
    }) =>
      renderStatusHuman(
        buildStatusReport({
          accounts,
          readings: [],
          reservations: [],
          now: NOW,
          live: true,
          views,
          slot: { changedAt: null, ...slot },
        }),
      );

    // When
    const text = withSlot({
      activeAccountId: "active",
      activeLabel: "Active Label",
      parkedIds: ["parked"],
      vaultOnlyIds: ["ghost"],
    });
    const unknown = withSlot({
      activeAccountId: null,
      activeLabel: null,
      parkedIds: ["parked"],
      vaultOnlyIds: [],
    });
    const empty = withSlot({ activeAccountId: null, activeLabel: null, parkedIds: [], vaultOnlyIds: [] });

    // Then
    expect(text).toContain("Default slot: the active account is now active (Active Label).");
    expect(text).toContain("Stored in the vault: parked.");
    expect(text).toContain("In the vault but not in the registry: ghost");
    expect(text).toContain("Active in the default slot now (the vault copy is only a backup).");
    expect(text).toContain("Stored in the vault (not in the default slot).");
    expect(text).toContain("stale entry");
    expect(text).toContain("In the vault.");
    expect(unknown).toContain("the vault does not know who is in it");
    expect(empty).not.toContain("Default slot:");
  });

  it("given an active slot account without obsolete copy, when rendering, then the plain active wording is used", () => {
    const account = makeAccount({ id: "active", configDir: null, accountHash: "h1" });
    const text = renderStatusHuman(
      buildStatusReport({
        accounts: [account],
        readings: [],
        reservations: [],
        now: NOW,
        live: true,
        views: [
          {
            account,
            role: SlotRole.Active,
            inSlot: true,
            vault: { state: "active", copyObsolete: false },
            runnableNow: true,
            identityIssue: null,
            blockedReason: null,
          },
        ],
        slot: {
          activeAccountId: "active",
          activeLabel: "active",
          parkedIds: [],
          vaultOnlyIds: [],
          changedAt: null,
        },
      }),
    );
    expect(text).toContain("Active in the default slot now.");
    expect(text).not.toContain("(the vault copy");
  });
});
