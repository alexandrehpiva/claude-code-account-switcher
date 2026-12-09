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

describe("slot dinâmico: papéis das contas", () => {
  it("dado o cofre com A ativa e B guardada, quando monta as visões, então vaulted vem do cofre e cada conta sem pasta tem o papel certo", () => {
    // Given
    const accounts = [
      account("a"),
      account("b"),
      account("pasta", { configDir: "/x/pasta" }),
      account("velha", { vaulted: true }),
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
    expect(byId.pasta?.role).toBe(SlotRole.Folder);
    expect(byId.pasta?.account.vaulted).toBe(false);
    expect(byId.velha?.role).toBe(SlotRole.Stale);
    expect(byId.velha?.account.vaulted).toBe(false);
    expect(byId.velha?.blockedReason).toContain("hoje é da conta a");
  });

  it("dado o cofre sem conta ativa, quando monta as visões, então a conta sem pasta segue como a do slot (comportamento anterior)", () => {
    // When
    const views = buildAccountViews([account("padrao")], emptyState());
    // Then
    expect(views[0]?.role).toBe(SlotRole.Assumed);
    expect(views[0]?.runnableNow).toBe(true);
  });
});

describe("cca status com o cofre", () => {
  it("dado A ativa e B guardada, quando roda status, então mostra quem está no slot e quem está guardada", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    // When
    const result = await runRegistry(box, clock, ["status"]);
    // Then
    expect(result.code).toBe(0);
    expect(result.out).toContain("Slot padrão: conta ativa agora é a.");
    expect(result.out).toContain("Guardadas no cofre: b.");
    expect(result.out).toContain("Ativa no slot padrão agora (a cópia do cofre é só backup).");
    expect(result.out).toContain("Guardada no cofre (não está no slot padrão).");
  });

  it("dado o status em JSON, quando lê, então traz o slot e o estado do cofre por conta, sem segredo", async () => {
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
    });
    const byId = Object.fromEntries(report.accounts.map((entry: { id: string }) => [entry.id, entry]));
    expect(byId.a.vault.state).toBe("parked");
    expect(byId.a.inSlot).toBe(false);
    expect(byId.b.inSlot).toBe(true);
  });

  it("dado o status sem nenhum estado de cofre, quando roda, então a saída continua sem as linhas do cofre", async () => {
    // Given
    await seedRegistry(box, [account("a", { configDir: "/x/a" })]);
    // When
    const result = await runRegistry(box, clock, ["status"]);
    // Then
    expect(result.out).not.toContain("Slot padrão");
    expect(result.out).not.toContain("cofre");
  });

  it("dado registro velho sem pasta com o slot de outra conta, quando roda status --live, então nenhuma conta guardada nem velha roda o claude", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b"), account("padrao")]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    const requests: unknown[] = [];
    const fake = {
      run: async (request: unknown) => {
        requests.push(request);
        return "Current session: 40% used · resets Dec 7 at 6:00pm (America/Sao_Paulo)";
      },
    };
    // When
    const result = await runRegistry(box, clock, ["status", "--live"], fake);
    // Then
    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(result.out).toContain("hoje é da conta a");
  });

  it("dado conta importada para o cofre, quando lista as contas, então o vaulted do JSON é o do cofre, não o do arquivo", async () => {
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

describe("cca choose e cca run --auto com o cofre", () => {
  it("dado A no slot (80%), B guardada (10%) e C com pasta (50%), quando escolhe, então só considera as que abrem agora e explica B", async () => {
    // Given
    await seedRegistry(box, [account("a"), account("b"), account("c", { configDir: "/x/c" })]);
    await seedSwapState(box, "a", { a: { state: "active" }, b: { state: "parked" } });
    await seedUsage(box, "a", 80);
    await seedUsage(box, "b", 10);
    await seedUsage(box, "c", 50);
    // When
    const result = await runRegistry(box, clock, ["choose", join(box.userHome, "projeto"), "--json"]);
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
        timeZone: "America/Sao_Paulo",
        limitGuardDir: join(box.userHome, "sem-limit-guard"),
      }),
      timeZone: "America/Sao_Paulo",
    });
    const runner = new FakeRunner(0);
    let stderr = "";
    const deps: LauncherCliDeps = {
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

  it("dado B com mais folga mas guardada, quando roda run --auto, então abre a conta de pasta própria com CLAUDE_CONFIG_DIR dela", async () => {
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
    expect(harness.out()).toContain("escolhida automaticamente");
  });

  it("dado A ativa no slot, quando roda run --auto, então abre sem CLAUDE_CONFIG_DIR (slot padrão)", async () => {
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

  it("dado a conta guardada pedida por id, quando roda run --account, então recusa com a instrução de trocar o slot e não executa nada", async () => {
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

  it("dado um id que não existe, quando consulta o diretório, então devolve undefined", async () => {
    // Given
    await seedRegistry(box, [account("a")]);
    // When / Then
    expect(await new IntegratedAccountDirectory(new AccountSource(box.paths)).get("zzz")).toBeUndefined();
  });
});

describe("policy init e accounts set-class", () => {
  it("dado que não há policy.json, quando roda policy init, então grava a proposta padrão em modo 0600", async () => {
    // When
    const result = await runRegistry(box, clock, ["policy", "init"]);
    // Then
    expect(result.code).toBe(0);
    const written = JSON.parse(await readFile(box.paths.policyFile, "utf8"));
    expect(written.folderRules.map((rule: { glob: string }) => rule.glob)).toEqual(["**/work/**"]);
    expect((await stat(box.paths.policyFile)).mode & 0o777).toBe(0o600);
    const shown = await runRegistry(box, clock, ["policy", "show"]);
    expect(shown.out).toContain("Política em vigor (policy.json)");
  });

  it("dado policy.json existente, quando roda policy init sem --force, então recusa e não muda o arquivo; com --force sobrescreve", async () => {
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

  it("dado uma conta de trabalho, quando roda set-class personal, então a classe muda no registro e a política passa a recusar a pasta de trabalho", async () => {
    // Given
    await seedRegistry(box, [account("a", { class: "work" })]);
    await runRegistry(box, clock, ["policy", "init"]);
    const folder = join(box.userHome, "work", "app");
    // When
    const before = await runRegistry(box, clock, ["policy", "check", folder, "a"]);
    const changed = await runRegistry(box, clock, ["accounts", "set-class", "a", "personal"]);
    const after = await runRegistry(box, clock, ["policy", "check", folder, "a"]);
    // Then
    expect(before.out).toContain("Pode");
    expect(changed.out).toContain("pessoal");
    expect(after.out).toContain("Não pode");
    expect((await new RegistryStore(box.paths.registryFile).load()).accounts[0]?.class).toBe("personal");
  });

  it("dado classe inválida ou conta desconhecida, quando roda set-class, então recusa sem gravar", async () => {
    // Given
    await seedRegistry(box, [account("a")]);
    // When
    const invalidClass = await runRegistry(box, clock, ["accounts", "set-class", "a", "chefe"]);
    const unknown = await runRegistry(box, clock, ["accounts", "set-class", "zzz", "work"]);
    // Then
    expect(invalidClass.code).toBe(1);
    expect(invalidClass.err).toContain("work");
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("Não conheço");
  });

  it("dado o set-class numa conta do cofre, quando grava, então o registro não ganha o vaulted derivado", async () => {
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

describe("discover com o slot dinâmico", () => {
  it("dado A ativa no cofre e o slot com a mesma conta, quando discover --default-slot --save, então não cria 'padrao'", async () => {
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
    expect(result.out).toContain("já está no registro");
    const ids = (await new RegistryStore(box.paths.registryFile).load()).accounts.map((entry) => entry.id);
    expect(ids).toEqual(["a"]);
  });
});
