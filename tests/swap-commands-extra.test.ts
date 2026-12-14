import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSwapRuntime, registerSwapCommands, type SwapCliDeps } from "../src/cli/swap-commands.js";
import type { KeychainPort } from "../src/core/types.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { folderCredentialService } from "../src/swap/identity.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { SHARED_OWNER_REFUSAL } from "../src/swap/vault.js";
import type { LoginProcessRunner } from "../src/swap/vault-login.js";
import {
  createLab,
  createLabWithAAndB,
  type FictionalAccount,
  KEYCHAIN_ACCOUNT,
  type Lab,
} from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

/** Vault that fails the test if touched: proves the refusal happens before any access. */
const untouchable: KeychainPort = {
  read: () => Promise.reject(new Error("real vault touched")),
  write: () => Promise.reject(new Error("real vault touched")),
  delete: () => Promise.reject(new Error("real vault touched")),
  exists: () => Promise.reject(new Error("real vault touched")),
};

class Capture {
  readonly out: string[] = [];
  readonly err: string[] = [];
  exitCode = -1;
}

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) throw new Error("fictitious account does not exist");
  return found;
}

async function run(lab: Lab, args: string[], capture: Capture, deps: SwapCliDeps = {}): Promise<void> {
  const program = new Command("cca").exitOverride();
  registerSwapCommands(program, {
    env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" },
    io: { out: (text) => capture.out.push(text), err: (text) => capture.err.push(text) },
    setExitCode: (code) => {
      capture.exitCode = code;
    },
    keychainAccount: KEYCHAIN_ACCOUNT,
    ...deps,
  });
  await program.parseAsync(args, { from: "user" });
}

/** Login runner that records what it was asked to run and reports a fixed exit code (it writes nothing). */
class RecordingLoginRunner implements LoginProcessRunner {
  readonly requests: { command: string; args: readonly string[] }[] = [];
  constructor(private readonly exitCode: number) {}
  async run(request: { command: string; args: readonly string[] }): Promise<number> {
    this.requests.push({ command: request.command, args: request.args });
    return this.exitCode;
  }
}

describe("cca vault: import, login and list (extra paths)", () => {
  it("given a folder source without --allow-shared-owner, when importing, then it refuses with the shared-holder explanation", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "import", "b", "--from", folder], capture);

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err).toEqual([SHARED_OWNER_REFUSAL]);
    expect(
      await lab
        .swapper()
        .vault.loadState()
        .then((state) => Object.keys(state.accounts)),
    ).toEqual([]);
  });

  it("given an empty slot, when importing from it, then the engine refusal goes to stderr with exit code 1", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "import", "a", "--from", "slot"], capture);

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.length).toBeGreaterThan(0);
    expect(capture.out).toEqual([]);
  });

  it("given a folder imported with --allow-shared-owner and a label, when importing, then it warns about two holders and registers the label", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const capture = new Capture();

    // When
    await run(
      lab,
      ["vault", "import", "b", "--from", folder, "--allow-shared-owner", "--label", "Account B"],
      capture,
    );

    // Then
    expect(capture.exitCode).toBe(0);
    expect(capture.err.join(" ")).toContain("two live holders");
    expect(capture.out.join("\n")).toContain("account b stored in the vault");
    expect(capture.out.join("\n")).toContain("added to the registry");
  });

  it("given the same account imported twice, when importing again, then the registry says the identity was updated", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    const first = new Capture();
    await run(lab, ["vault", "import", "a", "--from", "slot"], first);
    const second = new Capture();

    // When
    await run(lab, ["vault", "import", "a", "--from", "slot"], second);

    // Then
    expect(first.out.join("\n")).toContain("added to the registry");
    expect(second.out.join("\n")).toMatch(/already in the registry|stored in the vault/);
  });

  it("given an empty vault, when listing in text mode, then it says the vault is empty", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "list"], capture);

    // Then
    expect(capture.out).toEqual(["the vault is empty"]);
  });

  it("given an active and a parked account, when listing in text mode, then it marks the active one with an asterisk", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "list"], capture);

    // Then
    const lines = capture.out.filter((line) => line.includes("hash"));
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.startsWith("* a"))).toContain("active in slot");
    expect(lines.find((line) => line.startsWith("  b"))).toContain("parked");
  });

  it("given a slot switched outside cca, when listing as JSON, then the active account follows the slot", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await lab.seedSlot(account(lab, "b"), 1);
    const json = new Capture();

    // When
    await run(lab, ["vault", "list", "--json"], json);

    // Then
    const parsed = JSON.parse(json.out.join("\n"));
    expect(parsed.activeAccountId).toBe("b");
    expect(parsed.accounts.map((row: { id: string }) => row.id).sort()).toEqual(["a", "b"]);
  });

  it("given a login that exits non-zero, when running vault login, then the refusal goes to stderr and nothing is stored", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new RecordingLoginRunner(3);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "login", "b", "--email", "user@example.com", "--sso"], capture, {
      loginRunner: runner,
      baseEnv: { PATH: "/usr/bin" },
      claudeCommand: "fake-claude",
    });

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.join(" ")).toContain("exited with code 3");
    expect(runner.requests).toEqual([
      { command: "fake-claude", args: ["auth", "login", "--email", "user@example.com", "--sso"] },
    ]);
    expect(await lab.keychain.exists(folderCredentialService(SLOT_SERVICE, "x"), KEYCHAIN_ACCOUNT)).toBe(
      false,
    );
  });

  it("given an account already in the vault, when logging in without --replace, then it explains how to redo the login", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "login", "a"], capture, { loginRunner: new RecordingLoginRunner(0) });

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.join(" ")).toContain("--replace");
  });

  it("given a login on the real backend without --live, when logging in, then it refuses before running anything", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const runner = new RecordingLoginRunner(0);
    const capture = new Capture();

    // When
    await run(lab, ["vault", "login", "b"], capture, {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      platform: "macos",
      createSwapper: (config) => new HotSwapper({ ...config, keychain: untouchable }),
      loginRunner: runner,
    });

    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err.join(" ")).toContain("--live");
    expect(runner.requests).toEqual([]);
  });
});

describe("cca swap: restore, undo, no id and journal output (extra paths)", () => {
  it("given no target and no flag, when running swap, then it asks for the account with exit code 2", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["swap"], capture);

    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err).toEqual(["specify the target account: cca swap <id> [--dry-run]"]);
  });

  it("given a swap that happened, when restoring from its journal, then the slot returns to the backup and the exit code is 0", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await run(lab, ["swap", "b", "--recent-window-ms", "0"], new Capture());
    const log = new Capture();
    await run(lab, ["swap-log", "--json"], log);
    const swapRecord = (JSON.parse(log.out.join("\n")) as { id: string; kind: string }[]).find(
      (record) => record.kind === "swap",
    );
    const capture = new Capture();

    // When
    await run(lab, ["swap", "--restore", swapRecord?.id ?? "missing"], capture);

    // Then
    expect(capture.exitCode).toBe(0);
    expect(capture.out.join("\n")).toContain("slot restored from the swap backup");
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
  });

  it("given an unknown journal id, when restoring, then it is refused on stderr with exit code 1", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["swap", "--restore", "no-such-journal"], capture);

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.join(" ")).toContain("no journal with a backup");
  });

  it("given nothing to undo, when undoing, then the refusal goes to stderr with exit code 1", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["swap", "--undo"], capture);

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.length).toBeGreaterThan(0);
  });

  it("given a swap that succeeded, when it ran, then the journal id is printed and the swap-log text lists it", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const swap = new Capture();

    // When
    await run(lab, ["swap", "b", "--recent-window-ms", "0"], swap);
    const log = new Capture();
    await run(lab, ["swap-log"], log);

    // Then
    const journalLine = swap.out.find((line) => line.startsWith("journal: "));
    expect(journalLine).toBeDefined();
    const id = journalLine?.slice("journal: ".length) ?? "";
    expect(log.out.some((line) => line.startsWith(id) && line.includes("a -> b"))).toBe(true);
  });

  it("given a dry run, when planning, then the numbered plan lines are printed", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    const capture = new Capture();

    // When
    await run(lab, ["swap", "b", "--dry-run"], capture);

    // Then
    expect(capture.out[0]).toMatch(/^ {2}1\. /);
  });

  it("given a slot written by a recent holder, when swapping with the default window, then it refuses", async () => {
    // Given
    const lab = await createLabWithAAndB();
    labs.push(lab);
    await lab.renewSlot(account(lab, "a"), 2);
    const capture = new Capture();

    // When
    await run(lab, ["swap", "b", "--recent-window-ms", "600000"], capture);

    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.length).toBeGreaterThan(0);
  });
});

describe("createSwapRuntime defaults", () => {
  it("given no injected io or exit-code setter, when showing a successful report, then it writes to stdout and sets exit code 0", () => {
    // Given
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const previous = process.exitCode;
    const runtime = createSwapRuntime();

    // When
    runtime.show({
      outcome: "committed",
      journalId: "j-1",
      from: "a",
      to: "b",
      messages: ["done"],
    } as never);

    // Then
    expect(write).toHaveBeenCalledWith("done\n");
    expect(write).toHaveBeenCalledWith("journal: j-1\n");
    expect(process.exitCode).toBe(0);
    process.exitCode = previous;
  });

  it("given no injected io, when showing a failed report, then messages go to stderr and the exit code is 1", () => {
    // Given
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const previous = process.exitCode;
    const runtime = createSwapRuntime();

    // When
    runtime.show({ outcome: "refused", journalId: null, from: null, to: null, messages: ["nope"] } as never);

    // Then
    expect(write).toHaveBeenCalledWith("nope\n");
    expect(process.exitCode).toBe(1);
    process.exitCode = previous;
  });
});
