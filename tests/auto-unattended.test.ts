import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { autoConfigSchema } from "../src/auto/auto-config.js";
import { discoverOpenFolders } from "../src/auto/open-folders.js";
import type { AutoCliDeps } from "../src/cli/auto-commands.js";
import { SLOT_SERVICE } from "../src/swap/constants.js";
import { SwapStateStore, swapStatePath } from "../src/swap/state-store.js";
import { HotSwapper } from "../src/swap/swapper.js";
import {
  activeId,
  enable,
  FakeCommands,
  readEvents,
  runCca,
  seedUsage,
  setup,
  UNATTENDED,
  WA_NUMBER,
  WORK_A_B_PERSONAL_C,
  WORK_FOLDER,
} from "./auto-unattended-support.js";
import { KEYCHAIN_ACCOUNT, type Lab } from "./swap-helpers.js";

describe("troca automática sem o dono: regra de decisão", () => {
  it("dado o limiar atingido e duas candidatas com a mesma folga e a mesma expiração, quando roda, então troca para a da classe preferida e avisa pelo WhatsApp", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 40, 91);
    await seedUsage(lab, "b", 0);
    await seedUsage(lab, "c", 0);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    expect(commands.messages).toEqual([
      "Troquei a conta do Claude Code: saiu Work A (mail), 91% da semana usada; entrou Work B, 0% usado. As conversas abertas seguem; a próxima mensagem já sai pela conta nova. Para voltar: cca swap --undo.",
    ]);
    const wa = commands.calls.find((call) => call.command === "wa");
    expect(wa?.args).toEqual(["send", "text", WA_NUMBER, "-"]);
    expect((await readEvents(lab)).map((event) => event.type)).toEqual([
      "auto.decision",
      "auto.swap",
      "auto.notify",
    ]);
  });

  it("dado duas candidatas da mesma classe, quando roda, então vence a de mais folga", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
      { id: "d", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 50);
    await seedUsage(lab, "d", 20);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("d");
  });

  it("dado o intervalo mínimo, quando a ativa passa do limiar de novo logo após uma troca, então segura; bloqueada troca mesmo assim", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    await runCca(lab, commands, UNATTENDED);
    expect(await activeId(lab)).toBe("b");
    // When: 10 min depois, B em 95% e A com folga
    lab.clock.advance(10 * 60_000);
    await seedUsage(lab, "a", 10);
    await seedUsage(lab, "b", 95);
    await rmCache(lab);
    await runCca(lab, commands, UNATTENDED);
    // Then: segura
    expect(await activeId(lab)).toBe("b");
    const held = (await readEvents(lab)).filter((event) => event.type === "auto.decision").at(-1);
    expect(held).toMatchObject({ reason: "min-interval", action: "keep" });
    // When: B bloqueada (100%) dentro do mesmo intervalo
    lab.clock.advance(60_000);
    await seedUsage(lab, "b", 100);
    await rmCache(lab);
    await runCca(lab, commands, UNATTENDED);
    // Then: troca apesar do intervalo
    expect(await activeId(lab)).toBe("a");
  });

  it("dado a ativa bloqueada dentro do intervalo, quando roda, então troca", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 10);
    await new (await import("../src/auto/auto-state.js")).AutoStateStore(lab.paths.autoStateFile).save({
      version: 1,
      lastSwapAt: lab.clock.now().toISOString(),
      noCandidateKey: null,
      failureKey: null,
    });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
  });

  it("dado a ativa pessoal e a preferida com folga de sobra, quando roda, então volta para a preferida; sem folga de sobra, fica", async () => {
    // Given: C pessoal ativa
    const lab = await setup([
      { id: "c", cls: "personal", label: "Pessoal (Pro)" },
      { id: "a", cls: "work", label: "Work A (mail)" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "c", 30);
    await seedUsage(lab, "a", 75); // 75 > 90 - 20: ainda sem folga de sobra
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("c");
    // When: a preferida cai para 60%
    await seedUsage(lab, "a", 60);
    await rmCache(lab);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    expect(commands.messages[0]).toContain("entrou Work A (mail), 60% usado");
  });

  it("dado uma sessão claude aberta em pasta de trabalho, quando a ativa estoura e só a pessoal tem folga, então não troca; sem sessão, troca", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
      { id: "c", cls: "personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 96);
    await seedUsage(lab, "c", 5);
    commands.openWorkSession(WORK_FOLDER);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
    expect(commands.calls.some((call) => call.command === "lsof" && call.args.includes("200"))).toBe(true);
    // When: a sessão fecha
    commands.psOutput = "";
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("c");
  });

  it("dado a conta bloqueada com a cópia do cofre velha que volta antes das outras, quando nenhuma tem folga, então o aviso a cita como a primeira a voltar", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
      { id: "c", cls: "work", label: "Conta C" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100, undefined, 1798588800 + 172_800);
    await seedUsage(lab, "b", 100, undefined, 1798588800);
    await seedUsage(lab, "c", 100, undefined, 1798588800 + 86_400);
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("conta b ausente do estado");
    await store.save({ ...state, accounts: { ...state.accounts, b: { ...entry, vaultObsolete: true } } });
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("A primeira a voltar é Work B");
  });

  it("dado nenhuma conta abaixo do limiar e outra mais leve que ainda responde, quando roda, então troca para a mais leve", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 93);
    // When
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(await activeId(lab)).toBe("b");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("entrou Work B, 93% usado");
  });

  it("dado todas as contas bloqueadas, quando roda várias vezes, então avisa uma vez só e diz quando a primeira volta", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 100);
    await seedUsage(lab, "b", 100);
    // When
    await runCca(lab, commands, UNATTENDED);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("Nenhuma conta do Claude Code com folga: Work A, Work B");
    expect(commands.messages[0]).toContain("A primeira a voltar é");
    expect(await activeId(lab)).toBe("a");
  });

  it("dado uma candidata não medida, quando a ativa estoura, então ela não é candidata", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
  });

  it("dado a única candidata com a cópia do cofre velha (token renovado por fora), quando a ativa estoura, então não troca para ela", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "personal" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    const store = new SwapStateStore(swapStatePath(lab.paths));
    const state = await store.load();
    const entry = state.accounts.b;
    if (entry === undefined) throw new Error("conta b ausente do estado");
    await store.save({ ...state, accounts: { ...state.accounts, b: { ...entry, vaultObsolete: true } } });
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    const decision = (await readEvents(lab)).find((event) => event.type === "auto.decision");
    expect(decision).toMatchObject({ reason: "no-lighter", action: "keep" });
  });
});

describe("troca automática sem o dono: autorização", () => {
  it("dado nenhum auto.json, quando roda --apply --unattended, então recusa e não troca", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(2);
    expect(run.err.join("\n")).toContain("cca auto enable");
    expect(await activeId(lab)).toBe("a");
    expect(commands.calls).toEqual([]);
  });

  it("dado auto.json desligado por disable, quando roda, então recusa", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await runCca(lab, commands, ["disable"]);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
  });

  it("dado o slot real com auto.json ligado, quando roda --apply --unattended sem --live nem terminal, então troca sem pedir confirmação", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
      isInteractive: () => false,
    };
    await runCca(lab, commands, ["enable", "--notify-to", WA_NUMBER], real);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED, real);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
  });

  it("dado o slot real sem --unattended, quando roda --apply sem --live, então segue recusando (comportamento antigo)", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    const real: Partial<AutoCliDeps> = {
      env: { CCA_HOME: lab.paths.home, CCA_USER_HOME: lab.paths.userHome },
      createSwapper: (config) => new HotSwapper({ ...config, keychain: lab.keychain }),
    };
    await runCca(lab, commands, ["enable"], real);
    await seedUsage(lab, "a", 99);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, ["--apply", "--recent-window-ms", "0"], real);
    // Then
    expect(run.exitCode).toBe(2);
    expect(await activeId(lab)).toBe("a");
  });

  it("dado enable, config e disable, quando roda, então o auto.json é 0600 e reflete as chaves", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    // When
    await enable(lab, commands, ["--threshold", "85"]);
    // Then
    const saved = autoConfigSchema.parse(JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")));
    expect(saved).toMatchObject({
      enabled: true,
      unattended: true,
      authorizedBy: "teste",
      thresholdPercent: 85,
      minMinutesBetweenSwaps: 30,
      preferClass: "work",
      returnMarginPercent: 20,
      notify: { command: ["wa", "send", "text", WA_NUMBER, "-"] },
    });
    expect((await stat(lab.paths.autoConfigFile)).mode & 0o777).toBe(0o600);
    const shown = await runCca(lab, commands, ["config"]);
    expect(shown.out.join("\n")).toContain("Ligada: sim");
    await runCca(lab, commands, ["disable"]);
    const off = autoConfigSchema.parse(JSON.parse(await readFile(lab.paths.autoConfigFile, "utf8")));
    expect(off).toMatchObject({ enabled: false, unattended: false, thresholdPercent: 85 });
  });
});

describe("troca automática sem o dono: aviso e segredos", () => {
  it("dado o aviso falhando, quando a troca acontece, então a troca fica e o evento registra a falha", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    commands.failWa = true;
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("b");
    const notify = (await readEvents(lab)).find((event) => event.type === "auto.notify");
    expect(notify).toMatchObject({ action: "failed" });
  });

  it("dado a troca que falha e restaura, quando roda, então avisa a falha uma vez", async () => {
    // Given
    const lab = await setup([
      { id: "a", cls: "work", label: "Work A" },
      { id: "b", cls: "work", label: "Work B" },
    ]);
    const commands = new FakeCommands();
    const failing: Partial<AutoCliDeps> = {
      createSwapper: (config) =>
        new HotSwapper({
          ...config,
          hooks: {
            beforeStep: (step) => {
              if (step === "verify") throw new Error("falha injetada");
            },
          },
        }),
    };
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const first = await runCca(lab, commands, UNATTENDED, failing);
    lab.clock.advance(60_000);
    await runCca(lab, commands, UNATTENDED, failing);
    // Then
    expect(first.exitCode).toBe(1);
    expect(await activeId(lab)).toBe("a");
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain(
      "a troca falhou e o estado anterior foi restaurado; continua Work A",
    );
  });

  it("dado uma troca completa com aviso, quando varre eventos, saída, aviso e estado, então não há segredo nem e-mail", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    const files = [lab.paths.eventsFile, lab.paths.autoStateFile, lab.paths.autoConfigFile];
    const everything = [
      ...(await Promise.all(files.map((file) => readFile(file, "utf8")))),
      ...run.out,
      ...run.err,
      ...commands.messages,
      JSON.stringify(commands.calls.map((call) => call.args)),
    ].join("\n");
    for (const id of ["a", "b", "c"]) {
      for (const secret of lab.accounts[id]?.secrets(1) ?? []) expect(everything).not.toContain(secret);
    }
    expect(everything).not.toMatch(/FICT-|example\.invalid/);
  });
});

describe("agendamento no launchd (tudo com fakes)", () => {
  it("dado install-schedule, quando roda, então grava o plist com node, main.js, intervalo, log e PATH, e carrega com bootstrap", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    const plistFile = join(lab.root, "LaunchAgents", "com.claude-accounts.auto.plist");
    const where: Record<string, string> = { wa: "/opt/wa/bin/wa", claude: "/opt/claude/bin/claude" };
    const deps: Partial<AutoCliDeps> = {
      launchAgentFile: plistFile,
      mainScript: "/repo/dist/cli/main.js",
      nodePath: "/opt/node/bin/node",
      uid: 501,
      resolveExecutable: async (name) => where[name] ?? null,
      fileExists: async () => true,
    };
    // When
    const run = await runCca(lab, commands, ["install-schedule", "--every", "300"], deps);
    // Then
    expect(run.exitCode).toBe(0);
    const plist = await readFile(plistFile, "utf8");
    expect(plist).toContain("<string>/opt/node/bin/node</string>");
    expect(plist).toContain("<string>/repo/dist/cli/main.js</string>");
    expect(plist).toContain("<string>--unattended</string>");
    expect(plist).toContain("<key>StartInterval</key>\n  <integer>300</integer>");
    expect(plist).toContain(`<string>${lab.paths.autoLogFile}</string>`);
    const pathLine = plist.split("\n").find((line) => line.includes("/opt/wa/bin")) ?? "";
    expect(pathLine).toContain("/opt/claude/bin");
    expect(pathLine).toContain("/opt/node/bin");
    const launchctl = commands.calls.filter((call) => call.command === "launchctl");
    expect(launchctl.at(-1)?.args).toEqual(["bootstrap", "gui/501", plistFile]);
  });

  it("dado uninstall-schedule, quando roda, então descarrega com bootout e remove o plist", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    const plistFile = join(lab.root, "com.claude-accounts.auto.plist");
    await writeFile(plistFile, "<plist/>");
    const deps: Partial<AutoCliDeps> = { launchAgentFile: plistFile, uid: 501 };
    // When
    await runCca(lab, commands, ["uninstall-schedule"], deps);
    // Then
    expect(commands.calls.at(-1)).toMatchObject({
      command: "launchctl",
      args: ["bootout", "gui/501/com.claude-accounts.auto"],
    });
    await expect(stat(plistFile)).rejects.toThrow();
  });

  it("dado dist/cli/main.js inexistente, quando agenda, então recusa sem tocar no launchctl", async () => {
    // Given
    const lab = await setup([{ id: "a", cls: "work" }]);
    const commands = new FakeCommands();
    const deps: Partial<AutoCliDeps> = {
      launchAgentFile: join(lab.root, "x.plist"),
      uid: 501,
      fileExists: async () => false,
    };
    // When
    const run = await runCca(lab, commands, ["install-schedule"], deps);
    // Then
    expect(run.exitCode).toBe(1);
    expect(commands.calls.filter((call) => call.command === "launchctl")).toEqual([]);
  });
});

describe("descoberta das pastas das sessões claude", () => {
  it("dado ps e lsof, quando descobre, então devolve as pastas dos processos claude sem repetir", async () => {
    // Given
    const commands = new FakeCommands();
    commands.psOutput = "  10 /bin/zsh\n  20 /x/claude\n  30 /y/claude\n  40 /z/claude-helper\n";
    commands.lsofOutput = "p20\nfcwd\nn/work/a\np30\nfcwd\nn/work/a\n";
    // When
    const found = await discoverOpenFolders(commands);
    // Then
    expect(found).toEqual({ folders: ["/work/a"], unknown: false });
    expect(commands.calls[1]?.args).toEqual(["-a", "-d", "cwd", "-p", "20,30", "-Fn"]);
  });
});

async function rmCache(lab: Lab): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(join(lab.paths.home, "usage-cache.json"), { force: true });
}

describe("troca automática sem o dono: vigia", () => {
  async function pauseGuard(lab: Lab): Promise<void> {
    const { GuardStateStore, emptyGuardState } = await import("../src/guard/guard-state.js");
    await new GuardStateStore(lab.paths.guardStateFile).save({
      ...emptyGuardState(),
      paused: {
        at: lab.clock.now().toISOString(),
        version: "2.1.400",
        reason: "mark-missing",
        detail: "marcas ausentes: teste",
      },
    });
  }

  it("dado a troca pausada pelo vigia, quando roda --apply --unattended com o limiar estourado, então não troca, registra 'pausado pelo vigia' e a autorização do dono fica intacta", async () => {
    // Given
    const lab = await setup(WORK_A_B_PERSONAL_C);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 0);
    await seedUsage(lab, "c", 0);
    const authBefore = await readFile(lab.paths.autoConfigFile, "utf8");
    await pauseGuard(lab);
    // When
    const run = await runCca(lab, commands, UNATTENDED);
    // Then
    expect(run.exitCode).toBe(0);
    expect(await activeId(lab)).toBe("a");
    expect(run.out.join("\n")).toContain("pausado pelo vigia");
    const paused = (await readEvents(lab)).find((event) => event.action === "paused");
    expect(paused).toMatchObject({ type: "auto.decision", reason: "guard-paused", applied: false });
    expect(commands.messages).toEqual([]);
    expect(await readFile(lab.paths.autoConfigFile, "utf8")).toBe(authBefore);
    // When: o vigia religa (guard.json sem pausa)
    const { GuardStateStore, emptyGuardState } = await import("../src/guard/guard-state.js");
    await new GuardStateStore(lab.paths.guardStateFile).save(emptyGuardState());
    await runCca(lab, commands, UNATTENDED);
    // Then: volta a trocar
    expect(await activeId(lab)).toBe("b");
  });

  it("dado o slot com identidade mas sem credencial, quando a troca automática é recusada, então o vigia pausa por incoerência e avisa uma vez só", async () => {
    // Given: o Claude Code deixou o slot incoerente (identidade presente, item da credencial sumiu do Keychain)
    const lab = await setup([
      { id: "a", cls: "work" },
      { id: "b", cls: "work" },
    ]);
    const commands = new FakeCommands();
    await enable(lab, commands);
    await seedUsage(lab, "a", 95);
    await seedUsage(lab, "b", 10);
    await lab.keychain.delete(SLOT_SERVICE, KEYCHAIN_ACCOUNT);
    // When
    await runCca(lab, commands, UNATTENDED);
    await runCca(lab, commands, UNATTENDED);
    // Then
    const { GuardStateStore } = await import("../src/guard/guard-state.js");
    const state = await new GuardStateStore(lab.paths.guardStateFile).load();
    expect(state.paused).toMatchObject({ reason: "incoherent-slot" });
    expect(commands.messages).toHaveLength(1);
    expect(commands.messages[0]).toContain("Pausei a troca automática");
    expect(await activeId(lab)).toBe("a");
  });
});
