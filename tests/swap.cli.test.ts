import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIRMATION_WORD, registerSwapCommands, type SwapCliDeps } from "../src/cli/swap-commands.js";
import type { KeychainPort } from "../src/core/types.js";
import { HotSwapper } from "../src/swap/swapper.js";
import { createLab, type FictionalAccount, KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

const labs: Lab[] = [];
afterEach(async () => {
  while (labs.length > 0) {
    await labs.pop()?.cleanup();
  }
});

function account(lab: Lab, id: string): FictionalAccount {
  const found = lab.accounts[id];
  if (found === undefined) {
    throw new Error("fictitious account does not exist");
  }
  return found;
}

class Capture {
  readonly out: string[] = [];
  readonly err: string[] = [];
  exitCode = 0;
  all(): string {
    return [...this.out, ...this.err].join("\n");
  }
}

function labEnv(lab: Lab) {
  return { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome, CCA_KEYCHAIN_BACKEND: "file" };
}

async function run(args: string[], deps: SwapCliDeps, capture: Capture): Promise<void> {
  const program = new Command("cca").exitOverride();
  registerSwapCommands(program, {
    io: { out: (text) => capture.out.push(text), err: (text) => capture.err.push(text) },
    setExitCode: (code) => {
      capture.exitCode = code;
    },
    keychainAccount: KEYCHAIN_ACCOUNT,
    ...deps,
  });
  await program.parseAsync(args, { from: "user" });
}

/** Vault that fails the test if touched: proves the refusal happens before any access. */
const untouchable: KeychainPort = {
  read: () => Promise.reject(new Error("real vault touched")),
  write: () => Promise.reject(new Error("real vault touched")),
  delete: () => Promise.reject(new Error("real vault touched")),
  exists: () => Promise.reject(new Error("real vault touched")),
};

describe("cca swap on the Linux credentials-file backend", () => {
  it("given a temporary home, when importing on Linux without --live, then it runs (the files live under that home); given the real home, then it asks for --live and touches nothing", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await mkdir(join(lab.paths.userHome, ".claude"), { recursive: true });
    await writeFile(lab.paths.slotCredentialsFile, account(lab, "a").credential(1));
    await writeFile(
      lab.paths.defaultClaudeJson,
      JSON.stringify({ oauthAccount: account(lab, "a").oauthAccount }),
    );
    const env = { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome };
    const sandboxed = new Capture();
    const real = new Capture();
    // When
    await run(["vault", "import", "a", "--from", "slot"], { env, platform: "linux" }, sandboxed);
    await run(
      ["vault", "import", "b", "--from", "slot"],
      { env, platform: "linux", realHome: lab.paths.userHome },
      real,
    );
    // Then
    expect(sandboxed.exitCode).toBe(0);
    expect(real.exitCode).toBe(2);
    expect(real.err.join("\n")).toContain("--live");

    // And another spelling of the real home (a link to it, a trailing slash) is still the real home
    const link = join(lab.root, "home-link");
    await symlink(lab.paths.userHome, link);
    for (const spelling of [link, `${lab.paths.userHome}/`]) {
      const again = new Capture();
      await run(
        ["vault", "import", "c", "--from", "slot"],
        { env: { ...env, CCA_USER_HOME: spelling }, platform: "linux", realHome: lab.paths.userHome },
        again,
      );
      expect(again.exitCode).toBe(2);
    }
  });
});

describe("cca vault and cca swap in a lab", () => {
  it("given a lab, when importing A and B, listing, simulating, swapping, undoing and reading the journal, then everything works without --live and without leaking secrets", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    await lab.seedSlot(account(lab, "a"), 1);
    const folder = await lab.seedFolder(account(lab, "b"), 1);
    const env = labEnv(lab);
    const capture = new Capture();
    // When
    await run(["vault", "import", "a", "--from", "slot"], { env }, capture);
    await run(["vault", "import", "b", "--from", folder, "--allow-shared-owner"], { env }, capture);
    await run(["vault", "list", "--json"], { env }, capture);
    await run(["swap", "b", "--dry-run"], { env }, capture);
    const dry = capture.out.length;
    await run(["swap", "b", "--recent-window-ms", "0"], { env }, capture);
    expect(capture.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(account(lab, "b").credential(1));
    await run(["swap", "--undo", "--recent-window-ms", "0"], { env }, capture);
    expect(capture.exitCode).toBe(0);
    expect(await lab.readSlotCredential()).toBe(account(lab, "a").credential(1));
    await run(["swap-log"], { env }, capture);
    // Then
    expect(dry).toBeGreaterThan(5);
    expect(capture.out.some((line) => line.includes("committed"))).toBe(true);
    for (const secret of [...account(lab, "a").secrets(1), ...account(lab, "b").secrets(1)]) {
      expect(capture.all()).not.toContain(secret);
    }
  });

  it("given a refused swap (account not in the vault), when it runs, then the exit code is 1 and the message goes to stderr", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "zzz"], { env: labEnv(lab) }, capture);
    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.join(" ")).toMatch(/is not in the vault/);
  });
});

describe("real slot protection", () => {
  const realEnv = (lab: Lab) => ({ CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome });
  const guardDeps = (lab: Lab, extra: SwapCliDeps = {}): SwapCliDeps => ({
    env: realEnv(lab), // no CCA_KEYCHAIN_BACKEND=file: the backend is the real Keychain
    platform: "macos" as const,
    createSwapper: (config) => new HotSwapper({ ...config, keychain: untouchable }),
    ...extra,
  });

  it("given the real backend and no --live, when swapping, importing or undoing, then it refuses before touching the vault", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    for (const args of [
      ["swap", "b"],
      ["swap", "--undo"],
      ["vault", "import", "b", "--from", "slot"],
    ]) {
      const capture = new Capture();
      // When
      await run(args, guardDeps(lab), capture);
      // Then
      expect(capture.exitCode).toBe(2);
      expect(capture.err.join(" ")).toContain("--live");
    }
  });

  it("given --live in a non-interactive terminal, when swapping, then it refuses", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "b", "--live"], guardDeps(lab, { isInteractive: () => false }), capture);
    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err.join(" ")).toMatch(/interactive/);
  });

  it("given interactive --live with a wrong answer, when swapping, then it refuses without touching the vault", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(
      ["swap", "b", "--live"],
      guardDeps(lab, { isInteractive: () => true, ask: async () => "yes" }),
      capture,
    );
    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err.join(" ")).toMatch(/confirmation not received/);
  });

  it("given the file backend but CCA_USER_HOME equal to the real home, when swapping without --live, then it treats it as real and refuses", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "b"], { env: labEnv(lab), realHome: lab.paths.userHome }, capture);
    // Then
    expect(capture.exitCode).toBe(2);
  });

  it("given --live, a terminal and the right word, when swapping, then it proceeds to the swap (here with an injected lab vault)", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(
      ["swap", "zzz", "--live"],
      guardDeps(lab, {
        isInteractive: () => true,
        ask: async () => CONFIRMATION_WORD,
        createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      }),
      capture,
    );
    // Then: it reached the engine, which refused because the account is not in the vault (not for lack of confirmation)
    expect(capture.err.join(" ")).toMatch(/is not in the vault/);
  });

  it("given --dry-run on the real backend, when simulating, then it does not require --live and writes nothing", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    const seen: string[] = [];
    // When
    await run(
      ["swap", "b", "--dry-run"],
      guardDeps(lab, {
        createSwapper: (config) => {
          seen.push("created");
          return new HotSwapper({ ...config, keychain: lab.keychain });
        },
      }),
      capture,
    );
    // Then
    expect(seen).toEqual(["created"]);
    expect(capture.err.join(" ")).toMatch(/is not in the vault/);
  });
});
