import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutoStateStore } from "../src/auto/auto-state.js";
import { FileKeychain } from "../src/keychain/file-keychain.js";
import { RateLimitSource } from "../src/meter/rate-limit-source.js";
import { KeychainCredentialBook } from "../src/router/credential-book.js";
import { AutoStateHoldBook } from "../src/router/hold-book.js";
import { worstUtilization } from "../src/router/meter-feed.js";
import { WhatsAppAlerter } from "../src/router/owner-alert.js";
import { parseAutoReport } from "../src/router/swap-trigger.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { encodeVaultEnvelope } from "../src/swap/envelope.js";
import { FakeClock, makeAccount, makeSandbox, NOW, type Sandbox } from "./registry-support.js";

let box: Sandbox;

beforeEach(async () => {
  box = await makeSandbox();
});
afterEach(async () => {
  await box.cleanup();
});

const credential = (token: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "fictional-refresh", expiresAt } });

describe("parseAutoReport", () => {
  it("reads the outcome and the journal after the log lines of `cca auto --json`", () => {
    const stdout = `[2026-12-11T21:28:43.249Z] [limit-hook] swap: x\n${JSON.stringify(
      {
        version: 1,
        decision: { action: "swap", reason: "exit-blocked" },
        outcome: "committed",
        journalId: "j-1",
      },
      null,
      2,
    )}\n`;
    expect(parseAutoReport(stdout)).toEqual({
      outcome: "committed",
      journalId: "j-1",
      detail: "swap/exit-blocked",
    });
  });

  it("treats a missing or broken report as no attempt", () => {
    expect(parseAutoReport("nothing useful").outcome).toBeNull();
    expect(parseAutoReport("log\n{\nnot json").outcome).toBeNull();
  });
});

describe("worstUtilization", () => {
  it("takes the worse of the two windows, null without headers", () => {
    const prefix = "anthropic-ratelimit-unified-";
    expect(worstUtilization({ [`${prefix}5h-utilization`]: "0.4", [`${prefix}7d-utilization`]: "0.9" })).toBe(
      0.9,
    );
    expect(worstUtilization({})).toBeNull();
  });
});

describe("KeychainCredentialBook", () => {
  const clock = new FakeClock(NOW);

  async function book(slotExpiresInMs: number) {
    const keychain = new FileKeychain(box.paths.labKeychainDir);
    await keychain.write(
      SLOT_SERVICE,
      "tester",
      credential("slot-token-fictional", NOW.getTime() + slotExpiresInMs),
    );
    await keychain.write(
      "claude-accounts.work-b",
      "tester",
      encodeVaultEnvelope(credential("vault-token-fictional", NOW.getTime() + 1), { accountUuid: "x" }, NOW),
    );
    await mkdir(box.home, { recursive: true });
    await writeFile(
      join(box.home, "swap-state.json"),
      JSON.stringify({
        version: 1,
        activeAccountId: "work-a",
        lastSwap: null,
        accounts: {
          "work-a": {
            state: "active",
            accountHash: "aaaaaa",
            vaultObsolete: true,
            label: null,
            source: "slot",
            sourceFolder: null,
            updatedAt: NOW.toISOString(),
          },
          "work-b": {
            state: "parked",
            accountHash: "bbbbbb",
            vaultObsolete: false,
            label: null,
            source: "slot",
            sourceFolder: null,
            updatedAt: NOW.toISOString(),
          },
        },
      }),
    );
    return new KeychainCredentialBook({ paths: box.paths, keychain, keychainAccount: "tester", clock });
  }

  it("reads the slot credential and tells which account a token belongs to", async () => {
    const credentials = await book(3_600_000);
    expect(await credentials.slotCredential()).toEqual({ bearer: "slot-token-fictional" });
    expect(await credentials.ownerOf("slot-token-fictional")).toBe("work-a");
    expect(await credentials.ownerOf("vault-token-fictional")).toBe("work-b");
    expect(await credentials.ownerOf("unknown-token")).toBeNull();
  });

  it("does not offer a slot token that is about to expire", async () => {
    expect(await (await book(5_000)).slotCredential()).toBeNull();
  });
});

describe("AutoStateHoldBook", () => {
  it("records a refusal in the registry that auto-swap reads, until the reset", async () => {
    const clock = new FakeClock(NOW);
    const store = new AutoStateStore(box.paths.autoStateFile);
    const holds = new AutoStateHoldBook(store, clock);
    const until = new Date(NOW.getTime() + 3_600_000);
    expect(await holds.isHeld("work-a")).toBe(false);
    await holds.record("work-a", "five-hour", until);
    expect((await store.load()).observedRejections).toEqual([
      { accountId: "work-a", at: NOW.toISOString(), until: until.toISOString(), window: "five-hour" },
    ]);
    expect(await holds.isHeld("work-a")).toBe(true);
    expect(await holds.isHeld("work-b")).toBe(false);
    clock.advance(2 * 3_600_000);
    expect(await new AutoStateHoldBook(store, clock).isHeld("work-a")).toBe(false);
  });

  it("ignores a refusal without a future reset", async () => {
    const store = new AutoStateStore(box.paths.autoStateFile);
    await new AutoStateHoldBook(store, new FakeClock(NOW)).record("work-a", "week", null);
    expect((await store.load()).observedRejections).toEqual([]);
  });
});

describe("WhatsAppAlerter", () => {
  it("sends one message per situation through wa notify on the alarm session", async () => {
    const calls: Array<{ args: readonly string[]; input: string | undefined }> = [];
    await mkdir(box.home, { recursive: true });
    await writeFile(
      box.paths.autoConfigFile,
      JSON.stringify({
        version: 1,
        enabled: true,
        unattended: true,
        authorizedBy: null,
        authorizedAt: NOW.toISOString(),
        alarmSessionId: "session-1",
      }),
    );
    const { AutoConfigStore } = await import("../src/auto/auto-config.js");
    const alerter = new WhatsAppAlerter({
      config: new AutoConfigStore(box.paths.autoConfigFile),
      runner: {
        async run(_command, args, input) {
          calls.push({ args, input });
          return "";
        },
      },
      resolveExecutable: async () => "/fake/wa",
    });
    await alerter.once("k1", "texto um");
    await alerter.once("k1", "texto um de novo");
    await alerter.once("k2", "texto dois");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(["notify", "--kind", "question", "--session", "session-1", "--text", "-"]);
    expect(calls[0]?.input).toBe("texto um");
  });
});

describe("RateLimitSource staleness", () => {
  it("ignores a capture older than maxAgeMs", async () => {
    const file = join(box.home, "meter-input", "work-a.txt");
    await mkdir(join(box.home, "meter-input"), { recursive: true });
    await writeFile(file, "anthropic-ratelimit-unified-5h-utilization: 0.5\n");
    const clock = new FakeClock(new Date());
    const source = new RateLimitSource({ clock, fileFor: () => file, maxAgeMs: 60_000 });
    const account = makeAccount({ id: "work-a" });
    expect((await source.read(account))?.fiveHourPercent).toBe(50);
    const old = new Date(Date.now() - 120_000);
    await utimes(file, old, old);
    expect(await source.read(account)).toBeNull();
  });
});

describe("ProcessSwapTrigger", () => {
  it("runs `cca auto --unattended --apply --limit-hit --json` and reads its report", async () => {
    const script = join(box.root, "stub-main.mjs");
    await writeFile(
      script,
      `console.log("[stamp] line");
const report = { version: 1, decision: { action: process.argv.slice(2).join(" ") === "auto --unattended --apply --limit-hit --json" ? "swap" : "wrong-args", reason: "exit-blocked" }, outcome: "committed", journalId: "j-stub" };
console.log(JSON.stringify(report, null, 2));
`,
    );
    const { ProcessSwapTrigger } = await import("../src/router/swap-trigger.js");
    const attempt = await new ProcessSwapTrigger({
      nodePath: process.execPath,
      mainScript: script,
      env: {},
    }).run();
    expect(attempt).toEqual({ outcome: "committed", journalId: "j-stub", detail: "swap/exit-blocked" });
  });

  it("a script that does not exist is a failed attempt, not an exception", async () => {
    const { ProcessSwapTrigger } = await import("../src/router/swap-trigger.js");
    const attempt = await new ProcessSwapTrigger({
      nodePath: process.execPath,
      mainScript: join(box.root, "missing.mjs"),
      env: {},
    }).run();
    expect(attempt.outcome).toBeNull();
  });
});
