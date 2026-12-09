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
    throw new Error("conta fictícia inexistente");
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

/** Cofre que derruba o teste se for tocado: prova que a recusa acontece antes de qualquer acesso. */
const untouchable: KeychainPort = {
  read: () => Promise.reject(new Error("cofre real tocado")),
  write: () => Promise.reject(new Error("cofre real tocado")),
  delete: () => Promise.reject(new Error("cofre real tocado")),
  exists: () => Promise.reject(new Error("cofre real tocado")),
};

describe("cca vault e cca swap em laboratório", () => {
  it("dado laboratório, quando importa A e B, lista, simula, troca, desfaz e lê o diário, então tudo funciona sem --live e sem vazar segredo", async () => {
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

  it("dado troca recusada (conta fora do cofre), quando roda, então o código de saída é 1 e a mensagem vai ao erro", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "zzz"], { env: labEnv(lab) }, capture);
    // Then
    expect(capture.exitCode).toBe(1);
    expect(capture.err.join(" ")).toMatch(/não está no cofre/);
  });
});

describe("proteção do slot real", () => {
  const realEnv = (lab: Lab) => ({ CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome });
  const guardDeps = (lab: Lab, extra: SwapCliDeps = {}): SwapCliDeps => ({
    env: realEnv(lab), // sem CCA_KEYCHAIN_BACKEND=file: o backend é o Keychain real
    createSwapper: (config) => new HotSwapper({ ...config, keychain: untouchable }),
    ...extra,
  });

  it("dado backend real e sem --live, quando troca, importa ou desfaz, então recusa antes de tocar no cofre", async () => {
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

  it("dado --live em terminal não interativo, quando troca, então recusa", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "b", "--live"], guardDeps(lab, { isInteractive: () => false }), capture);
    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err.join(" ")).toMatch(/interativo/);
  });

  it("dado --live interativo com resposta errada, quando troca, então recusa sem tocar no cofre", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(
      ["swap", "b", "--live"],
      guardDeps(lab, { isInteractive: () => true, ask: async () => "sim" }),
      capture,
    );
    // Then
    expect(capture.exitCode).toBe(2);
    expect(capture.err.join(" ")).toMatch(/confirmação não recebida/);
  });

  it("dado backend de arquivo mas CCA_USER_HOME igual à home real, quando troca sem --live, então trata como real e recusa", async () => {
    // Given
    const lab = await createLab();
    labs.push(lab);
    const capture = new Capture();
    // When
    await run(["swap", "b"], { env: labEnv(lab), realHome: lab.paths.userHome }, capture);
    // Then
    expect(capture.exitCode).toBe(2);
  });

  it("dado --live, terminal e a palavra certa, quando troca, então segue para a troca (aqui com cofre de laboratório injetado)", async () => {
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
    // Then: chegou ao motor, que recusou por a conta não estar no cofre (não por falta de confirmação)
    expect(capture.err.join(" ")).toMatch(/não está no cofre/);
  });

  it("dado --dry-run no backend real, quando simula, então não exige --live e não grava nada", async () => {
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
          seen.push("criado");
          return new HotSwapper({ ...config, keychain: lab.keychain });
        },
      }),
      capture,
    );
    // Then
    expect(seen).toEqual(["criado"]);
    expect(capture.err.join(" ")).toMatch(/não está no cofre/);
  });
});
