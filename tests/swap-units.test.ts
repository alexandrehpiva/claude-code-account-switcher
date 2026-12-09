import { mkdir, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeJsonError,
  readOauthAccount,
  removeIfEmpty,
  replaceOauthAccount,
} from "../src/swap/claude-json.js";
import { SLOT_SERVICE, SourceKind } from "../src/swap/constants.js";
import {
  decodeBackupEnvelope,
  decodeVaultEnvelope,
  encodeBackupEnvelope,
  encodeVaultEnvelope,
  looksLikeClaudeCredential,
  refreshTokenOf,
} from "../src/swap/envelope.js";
import { SwapRefusalCode, SwapRefusedError } from "../src/swap/errors.js";
import { accountHashOf, folderCredentialService, tryAccountHash } from "../src/swap/identity.js";
import { JournalStore } from "../src/swap/journal.js";
import { SwapLock, systemProcessAlive } from "../src/swap/lock.js";
import { collectSecrets, Redactor } from "../src/swap/redaction.js";
import { emptyState, SwapStateStore } from "../src/swap/state-store.js";
import {
  createLab,
  createLabWithAAndB,
  FaultyKeychain,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
  MutableClock,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

async function newLab(): Promise<Lab> {
  const lab = await createLab();
  labs.push(lab);
  return lab;
}

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) throw new Error("fictitious account does not exist");
  return found;
}

describe("swap: .claude.json editing", () => {
  it("given a missing file, when reading, then it reports absence without creating it", async () => {
    const lab = await newLab();
    expect(await readOauthAccount(lab.slotJson)).toEqual({ exists: false, oauthAccount: undefined });
    await expect(stat(lab.slotJson)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given invalid JSON or a non-object, when reading, then it refuses with a ClaudeJsonError and leaves the file", async () => {
    // Given
    const lab = await newLab();
    await writeFile(lab.slotJson, "{broken", "utf8");

    // When / Then
    await expect(readOauthAccount(lab.slotJson)).rejects.toThrow(/not valid JSON/);
    await writeFile(lab.slotJson, "[1]", "utf8");
    await expect(readOauthAccount(lab.slotJson)).rejects.toBeInstanceOf(ClaudeJsonError);
    expect(await readFile(lab.slotJson, "utf8")).toBe("[1]");
  });

  it("given an oauthAccount that is not an object, when reading, then it is treated as absent", async () => {
    const lab = await newLab();
    await writeFile(lab.slotJson, JSON.stringify({ oauthAccount: "oops" }), "utf8");
    expect(await readOauthAccount(lab.slotJson)).toEqual({ exists: true, oauthAccount: undefined });
  });

  it("given a path that is a directory, when reading, then the non-ENOENT error propagates", async () => {
    const lab = await newLab();
    await mkdir(lab.slotJson, { recursive: true });
    await expect(readOauthAccount(lab.slotJson)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("given a file indented with tabs, when replacing oauthAccount, then the tab indentation and other keys are preserved", async () => {
    // Given
    const lab = await newLab();
    await writeFile(lab.slotJson, '{\n\t"keep": 1,\n\t"oauthAccount": {"accountUuid": "old"}\n}\n', "utf8");

    // When
    await replaceOauthAccount(lab.slotJson, account(lab, "a").oauthAccount);

    // Then
    const text = await readFile(lab.slotJson, "utf8");
    expect(text).toContain('\n\t"keep": 1');
    expect(text.endsWith("\n")).toBe(true);
    expect(JSON.parse(text).oauthAccount).toEqual(account(lab, "a").oauthAccount);
  });

  it("given a single-line file without trailing newline, when replacing, then it stays single-line", async () => {
    // Given
    const lab = await newLab();
    await writeFile(lab.slotJson, '{"keep":1}', "utf8");

    // When
    await replaceOauthAccount(lab.slotJson, account(lab, "a").oauthAccount);

    // Then
    const text = await readFile(lab.slotJson, "utf8");
    expect(text).not.toContain("\n");
    expect(JSON.parse(text).keep).toBe(1);
  });

  it("given a file with unindented continuation lines, when replacing, then it falls back to two spaces", async () => {
    // Given
    const lab = await newLab();
    await writeFile(lab.slotJson, '{\n"keep": 1\n}\n', "utf8");

    // When
    await replaceOauthAccount(lab.slotJson, account(lab, "b").oauthAccount);

    // Then
    expect(await readFile(lab.slotJson, "utf8")).toContain('\n  "keep": 1');
  });

  it("given no file and nothing to write, when replacing with undefined, then it does nothing", async () => {
    const lab = await newLab();
    await replaceOauthAccount(lab.slotJson, undefined);
    await expect(stat(lab.slotJson)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("given no file, when replacing with an account, then it creates a private file with only that key", async () => {
    // Given
    const lab = await newLab();
    await mkdir(lab.paths.userHome, { recursive: true });

    // When
    await replaceOauthAccount(lab.slotJson, account(lab, "a").oauthAccount);

    // Then
    expect(JSON.parse(await readFile(lab.slotJson, "utf8"))).toEqual({
      oauthAccount: account(lab, "a").oauthAccount,
    });
    expect((await stat(lab.slotJson)).mode & 0o777).toBe(0o600);
  });

  it("given a file that only holds oauthAccount, when removing the key and cleaning up, then the file is deleted; with other keys it stays", async () => {
    // Given
    const lab = await newLab();
    await replaceOauthAccount(lab.slotJson, account(lab, "a").oauthAccount);

    // When
    await replaceOauthAccount(lab.slotJson, undefined);
    await removeIfEmpty(lab.slotJson);

    // Then
    await expect(stat(lab.slotJson)).rejects.toMatchObject({ code: "ENOENT" });

    // Given: a file with another key
    await writeFile(lab.slotJson, '{"other":1}', "utf8");
    await removeIfEmpty(lab.slotJson);
    expect(await readFile(lab.slotJson, "utf8")).toBe('{"other":1}');
    await removeIfEmpty(join(lab.root, "absent.json"));
  });
});

describe("swap: identity, envelopes and redaction", () => {
  it("given an oauthAccount, when hashing, then it is six hex chars; without uuid it throws and tryAccountHash gives undefined", async () => {
    const lab = await newLab();
    expect(accountHashOf(account(lab, "a").oauthAccount)).toMatch(/^[0-9a-f]{6}$/);
    expect(() => accountHashOf({ emailAddress: "user@example.com" })).toThrow(/no accountUuid/);
    expect(() => accountHashOf({ accountUuid: "" })).toThrow(/no accountUuid/);
    expect(tryAccountHash({ emailAddress: "user@example.com" })).toBeUndefined();
    expect(tryAccountHash(undefined)).toBeUndefined();
    expect(tryAccountHash(account(lab, "a").oauthAccount)).toBe(
      accountHashOf(account(lab, "a").oauthAccount),
    );
  });

  it("given the slot (null config dir) and a folder, when naming the item, then they differ and the slot keeps the bare name", () => {
    expect(folderCredentialService(SLOT_SERVICE, null)).toBe(SLOT_SERVICE);
    expect(folderCredentialService(SLOT_SERVICE, "/home/user/folder")).toMatch(
      new RegExp(`^${SLOT_SERVICE}-[0-9a-f]{8}$`),
    );
  });

  it("given envelopes, when encoding and decoding, then they round-trip; garbage is rejected", async () => {
    // Given
    const lab = await newLab();
    const when = new Date("2026-12-07T12:00:00.000Z");
    const identity = account(lab, "a").oauthAccount;

    // When / Then
    const vault = decodeVaultEnvelope(encodeVaultEnvelope("cred", identity, when));
    expect(vault).toMatchObject({ credential: "cred", oauthAccount: identity });
    const backup = decodeBackupEnvelope(encodeBackupEnvelope(undefined, undefined, false, when));
    expect(backup).toMatchObject({ slotCredential: null, oauthAccount: null, claudeJsonExisted: false });
    expect(() => decodeVaultEnvelope('{"version":2}')).toThrow();
    expect(() => decodeBackupEnvelope("not json")).toThrow();
  });

  it("given strings, when checking credential shape, then only JSON with a claudeAiOauth block passes", () => {
    expect(looksLikeClaudeCredential('{"claudeAiOauth":{"accessToken":"x"}}')).toBe(true);
    expect(looksLikeClaudeCredential('{"claudeAiOauth":"x"}')).toBe(false);
    expect(looksLikeClaudeCredential("[]")).toBe(false);
    expect(looksLikeClaudeCredential("plain text")).toBe(false);
  });

  it("given a non-JSON credential and short values, when collecting and redacting, then the whole text is masked and short values are ignored", () => {
    // Given
    const secrets = collectSecrets("plain-secret-text", { emailAddress: "ab", displayName: "Long Name" });
    const redactor = new Redactor();
    redactor.add(secrets);
    redactor.add(["xy"]);

    // When
    const masked = redactor.apply("leak plain-secret-text and Long Name and xy");

    // Then
    expect(masked).toBe("leak [redacted] and [redacted] and xy");
  });

  it("given JSON credential with a non-record claudeAiOauth, when collecting, then only the whole text is a secret", () => {
    expect(collectSecrets('{"claudeAiOauth":"abcdef"}', undefined)).toEqual(['{"claudeAiOauth":"abcdef"}']);
    expect(collectSecrets("[1,2,3,4]", undefined)).toEqual(["[1,2,3,4]"]);
  });
});

describe("swap: state, journal and lock", () => {
  it("given no state file, when loading, then it returns the empty state; a directory in its place propagates the error", async () => {
    // Given
    const lab = await newLab();
    const file = join(lab.root, "state.json");

    // When / Then
    expect(await new SwapStateStore(file).load()).toEqual(emptyState());
    await mkdir(join(lab.root, "dir-state"));
    await expect(new SwapStateStore(join(lab.root, "dir-state")).load()).rejects.toMatchObject({
      code: "EISDIR",
    });
  });

  it("given an unknown journal id and no journal folder, when reading, then get is undefined and list is empty", async () => {
    // Given
    const lab = await newLab();
    const store = new JournalStore(join(lab.root, "no-journal"), new MutableClock(new Date()));

    // When / Then
    expect(await store.get("nope")).toBeUndefined();
    expect(await store.list()).toEqual([]);
  });

  it("given two journals started in the same instant, when creating, then ids get increasing sequence numbers and list is oldest first", async () => {
    // Given
    const lab = await newLab();
    const store = new JournalStore(
      join(lab.root, "journal"),
      new MutableClock(new Date("2026-12-07T12:00:00.000Z")),
    );
    const entry = { kind: "swap", from: "a", to: "b", fromHash: "aaaaaa", toHash: "bbbbbb" } as const;

    // When
    const first = await store.create(entry);
    const second = await store.create(entry);
    await store.markStep(first, "lock", "done", "note");
    await store.finish(first, "committed", null);

    // Then
    expect(first.id.endsWith("-01")).toBe(true);
    expect(second.id.endsWith("-02")).toBe(true);
    expect((await store.list()).map((record) => record.id)).toEqual([first.id, second.id]);
    expect((await store.get(first.id))?.steps[0]).toMatchObject({
      step: "lock",
      status: "done",
      note: "note",
    });
  });

  it("given a journal folder that is a file, when listing, then the non-ENOENT error propagates", async () => {
    const lab = await newLab();
    const file = join(lab.root, "not-a-folder");
    await writeFile(file, "x", "utf8");
    await expect(new JournalStore(file, new MutableClock(new Date())).list()).rejects.toBeDefined();
  });

  describe("lock", () => {
    it("given a lock held by a live process, when acquiring again, then it is refused until released", async () => {
      // Given
      const lab = await newLab();
      const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
      const lock = new SwapLock(join(lab.root, "swap.lock"), clock, 60_000);
      const handle = await lock.acquire();

      // When
      const second = lock.acquire();

      // Then
      await expect(second).rejects.toBeInstanceOf(SwapRefusedError);
      await handle.release();
      const third = await lock.acquire();
      expect(third.tookOverStale).toBe(false);
      await third.release();
    });

    it("given a lock whose holder is dead, when acquiring, then it is taken over and flagged", async () => {
      // Given
      const lab = await newLab();
      const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
      const file = join(lab.root, "swap.lock");
      await new SwapLock(file, clock, 60_000).acquire();

      // When
      const handle = await new SwapLock(file, clock, 60_000, () => false).acquire();

      // Then
      expect(handle.tookOverStale).toBe(true);
      await handle.release();
    });

    it("given a live holder but an expired lock, when acquiring, then it is taken over", async () => {
      // Given
      const lab = await newLab();
      const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
      const file = join(lab.root, "swap.lock");
      await new SwapLock(file, clock, 1_000).acquire();
      clock.advance(5_000);

      // When
      const handle = await new SwapLock(file, clock, 1_000, () => true).acquire();

      // Then
      expect(handle.tookOverStale).toBe(true);
    });

    it("given a fresh unreadable lock file, when acquiring, then it is busy: its writer may still be at work", async () => {
      // Given
      const lab = await newLab();
      const file = join(lab.root, "swap.lock");
      await writeFile(file, "", "utf8");

      // When / Then
      await expect(new SwapLock(file, new MutableClock(new Date()), 60_000).acquire()).rejects.toMatchObject({
        code: SwapRefusalCode.LockBusy,
      });
      expect(await readFile(file, "utf8")).toBe("");
    });

    it("given an unreadable lock file older than the grace period, when acquiring, then it counts as stale", async () => {
      // Given
      const lab = await newLab();
      const file = join(lab.root, "swap.lock");
      await writeFile(file, "garbage", "utf8");
      const old = new Date(Date.now() - 60_000);
      await utimes(file, old, old);

      // When
      const handle = await new SwapLock(file, new MutableClock(new Date()), 60_000).acquire();

      // Then
      expect(handle.tookOverStale).toBe(true);
    });

    it("given a lock taken over by another swap, when the first releases, then the new holder's lock stays", async () => {
      // Given
      const lab = await newLab();
      const clock = new MutableClock(new Date("2026-12-07T12:00:00.000Z"));
      const file = join(lab.root, "swap.lock");
      const first = await new SwapLock(file, clock, 60_000).acquire();
      const second = await new SwapLock(file, clock, 60_000, () => false).acquire();

      // When
      await first.release();

      // Then
      await expect(stat(file)).resolves.toBeDefined();
      await second.release();
      await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("given a lock path whose parent is a file, when acquiring, then the unexpected error propagates", async () => {
      // Given
      const lab = await newLab();
      const blocker = join(lab.root, "blocker");
      await writeFile(blocker, "x", "utf8");

      // When / Then
      await expect(
        new SwapLock(join(blocker, "swap.lock"), new MutableClock(new Date()), 1000).acquire(),
      ).rejects.toBeDefined();
    });

    it("given real pids, when checking liveness, then the current process is alive and an absurd pid is not", () => {
      expect(systemProcessAlive(process.pid)).toBe(true);
      expect(systemProcessAlive(2_147_483_000)).toBe(false);
    });
  });
});

describe("swap: vault edge cases", () => {
  it("given a vault item with an unknown format, when getting it, then it refuses without echoing the content", async () => {
    // Given
    const lab = await newLab();
    await lab.keychain.write("claude-accounts.a", KEYCHAIN_ACCOUNT, "SECRET-GARBAGE");

    // When
    const result = lab.swapper().vault.get("a");

    // Then
    await expect(result).rejects.toThrow(/format I do not recognize/);
    await expect(result).rejects.not.toThrow(/SECRET-GARBAGE/);
  });

  it("given a keychain that corrupts writes, when putting, then the readback mismatch is reported", async () => {
    // Given
    const lab = await newLab();
    const faulty = new FaultyKeychain(lab.keychain);
    faulty.corruptWritesTo = () => true;
    const vault = lab.swapper({ keychain: faulty }).vault;

    // When
    const result = vault.put("a", account(lab, "a").credential(1), account(lab, "a").oauthAccount);

    // Then
    await expect(result).rejects.toThrow(/readback of the vault item for account a does not match/);
  });

  it("given an empty slot, when importing, then it says no credential was found", async () => {
    const lab = await newLab();
    await expect(lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null)).rejects.toThrow(
      /no credential found/,
    );
  });

  it("given a slot item that is not a Claude credential, when importing, then it refuses", async () => {
    // Given
    const lab = await newLab();
    await lab.keychain.write(SLOT_SERVICE, KEYCHAIN_ACCOUNT, "not a credential");

    // When / Then
    await expect(lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null)).rejects.toThrow(
      /shape of a Claude Code credential/,
    );
  });

  it("given a credential without identity, when importing, then it refuses because nobody is logged in", async () => {
    // Given
    const lab = await newLab();
    await lab.keychain.write(SLOT_SERVICE, KEYCHAIN_ACCOUNT, account(lab, "a").credential(1));

    // When / Then
    await expect(lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null)).rejects.toThrow(
      /no oauthAccount/,
    );
  });

  it("given the same real account under another id, when importing, then it refuses with the single-id rule", async () => {
    // Given
    const lab = await newLab();
    await lab.seedSlot(account(lab, "a"), 1);
    await lab.swapper().vault.import("a", { kind: SourceKind.Slot }, null);

    // When / Then
    await expect(lab.swapper().vault.import("a2", { kind: SourceKind.Slot }, null)).rejects.toThrow(
      /already in the vault as a;/,
    );
  });

  it("given a different account now in the slot, when importing it, then the previous active one is marked stale with a warning", async () => {
    // Given
    const lab = await newLab();
    await lab.seedSlot(account(lab, "a"), 1);
    const vault = lab.swapper().vault;
    await vault.import("a", { kind: SourceKind.Slot }, null);
    await lab.seedSlot(account(lab, "b"), 1);

    // When
    const result = await vault.import("b", { kind: SourceKind.Slot }, null);

    // Then
    expect(result.warnings.join(" ")).toContain("account a was marked active and was replaced outside cca");
    const state = await vault.loadState();
    expect(state.activeAccountId).toBe("b");
    expect(state.accounts.a).toMatchObject({ state: "parked", vaultObsolete: true });
  });

  it("given a credentials file in a folder, when importing from the folder, then it falls back to the file", async () => {
    // Given
    const lab = await newLab();
    const folder = join(lab.root, "folder-file");
    await mkdir(folder, { recursive: true });
    await writeFile(
      join(folder, ".claude.json"),
      JSON.stringify({ oauthAccount: account(lab, "c").oauthAccount }),
    );
    await writeFile(join(folder, ".credentials.json"), account(lab, "c").credential(1));

    // When
    const result = await lab.swapper().vault.import("c", { kind: SourceKind.Folder, path: folder }, "C", {
      allowSharedOwner: true,
    });

    // Then
    expect(result.source).toBe("folder");
    expect((await lab.swapper().vault.get("c")).credential).toBe(account(lab, "c").credential(1));
  });

  it("given a recorded login, when logging in again, then guard rails apply: bad shape, missing replace, other account, active stays active", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const vault = lab.swapper().vault;
    const a = account(lab, "a");
    const b = account(lab, "b");

    // When / Then
    await expect(vault.recordLogin("n", "garbage", a.oauthAccount, null, false)).rejects.toThrow(
      /expected Claude Code shape/,
    );
    await expect(vault.recordLogin("a", a.credential(2), a.oauthAccount, null, false)).rejects.toThrow(
      /--replace/,
    );
    await expect(vault.recordLogin("a", b.credential(2), b.oauthAccount, null, true)).rejects.toThrow(
      /different real account/,
    );
    await expect(vault.recordLogin("zz", b.credential(2), b.oauthAccount, null, false)).rejects.toThrow(
      /already in the vault as b/,
    );
    const result = await vault.recordLogin("a", a.credential(2), a.oauthAccount, "Renamed", true);
    expect(result.source).toBe("login");
    const state = await vault.loadState();
    expect(state.accounts.a).toMatchObject({ state: "active", vaultObsolete: true, label: "Renamed" });
  });
});

describe("refreshTokenOf", () => {
  it("given a credential, when reading its refresh token, then it is returned; for other shapes it is undefined", () => {
    expect(refreshTokenOf(JSON.stringify({ claudeAiOauth: { refreshToken: "r1" } }))).toBe("r1");
    expect(refreshTokenOf(JSON.stringify({ claudeAiOauth: {} }))).toBeUndefined();
    expect(refreshTokenOf(JSON.stringify({ other: 1 }))).toBeUndefined();
    expect(refreshTokenOf("not json")).toBeUndefined();
  });
});
