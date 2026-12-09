import { homedir, userInfo } from "node:os";
import { createInterface } from "node:readline/promises";
import type { Command } from "commander";
import { type CcaEnv, resolvePaths } from "../core/paths.js";
import { type ClockPort, systemClock } from "../core/types.js";
import { createKeychain } from "../keychain/factory.js";
import { NodeProcessRunner } from "../launcher/node-process-runner.js";
import { RegistryStore } from "../registry/store.js";
import { registerVaultAccount } from "../registry/vault-registration.js";
import { SourceKind, SwapOutcome } from "../swap/constants.js";
import { SwapRefusedError } from "../swap/errors.js";
import { HotSwapper, type SwapReport } from "../swap/swapper.js";
import { SHARED_OWNER_REFUSAL } from "../swap/vault.js";
import { type LoginProcessRunner, VaultLogin } from "../swap/vault-login.js";

/** Palavra que o dono digita para confirmar uma operação sobre o slot REAL. */
export const CONFIRMATION_WORD = "confirmo";

export interface SwapCliIo {
  out(text: string): void;
  err(text: string): void;
}

export interface SwapCliDeps {
  readonly env?: CcaEnv;
  readonly io?: SwapCliIo;
  readonly clock?: ClockPort;
  /** Pergunta interativa ao dono. Padrão: readline no terminal. */
  readonly ask?: (question: string) => Promise<string>;
  /** O padrão olha se stdin é um terminal. */
  readonly isInteractive?: () => boolean;
  readonly keychainAccount?: string;
  /** Home real do usuário, para detectar um CCA_USER_HOME apontando para o estado de verdade. */
  readonly realHome?: string;
  readonly setExitCode?: (code: number) => void;
  /** Executa o `claude auth login` do `cca vault login`. Padrão: processo real com stdio herdado. Testes injetam um fake. */
  readonly loginRunner?: LoginProcessRunner;
  /** Ambiente do dono repassado ao login (sem as variáveis de conta). Padrão: process.env. */
  readonly baseEnv?: Readonly<Record<string, string | undefined>>;
  readonly claudeCommand?: string;
  /** Só testes: troca o motor (ex.: com ganchos de falha). */
  readonly createSwapper?: (config: ConstructorParameters<typeof HotSwapper>[0]) => HotSwapper;
}

const defaultIo: SwapCliIo = {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
};

async function defaultAsk(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

export interface LiveFlags {
  live?: boolean;
}

/** Peças compartilhadas pelos comandos que tocam o slot (swap, vault, auto): contexto, autorização e saída. */
export interface SwapRuntime {
  readonly io: SwapCliIo;
  setExitCode(code: number): void;
  context(recentWriteWindowMs?: number): {
    paths: ReturnType<typeof resolvePaths>;
    swapper: HotSwapper;
    touchesReal: boolean;
    keychain: ReturnType<typeof createKeychain>["keychain"];
    keychainAccount: string;
  };
  authorize(touchesReal: boolean, flags: LiveFlags, what: string): Promise<boolean>;
  show(report: SwapReport): void;
}

export function createSwapRuntime(deps: SwapCliDeps = {}): SwapRuntime {
  const io = deps.io ?? defaultIo;
  const setExitCode =
    deps.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });

  function context(recentWriteWindowMs?: number) {
    const paths = resolvePaths(deps.env);
    const selection = createKeychain(deps.env);
    const touchesReal = selection.backend === "keychain" || paths.userHome === (deps.realHome ?? homedir());
    const keychainAccount = deps.keychainAccount ?? userInfo().username;
    const config = {
      paths,
      keychain: selection.keychain,
      keychainAccount,
      clock: deps.clock ?? systemClock,
      ...(recentWriteWindowMs === undefined ? {} : { recentWriteWindowMs }),
    };
    const swapper = deps.createSwapper === undefined ? new HotSwapper(config) : deps.createSwapper(config);
    return { paths, swapper, touchesReal, keychain: selection.keychain, keychainAccount };
  }

  async function authorize(touchesReal: boolean, flags: LiveFlags, what: string): Promise<boolean> {
    if (!touchesReal) {
      return true;
    }
    if (flags.live !== true) {
      io.err(
        `isto ${what} na conta REAL do Claude Code: use --live, com você presente. Para ensaiar, use --dry-run.`,
      );
      setExitCode(2);
      return false;
    }
    const interactive = (deps.isInteractive ?? (() => process.stdin.isTTY === true))();
    if (!interactive) {
      io.err("o modo --live só roda em terminal interativo, com o dono presente");
      setExitCode(2);
      return false;
    }
    const answer = await (deps.ask ?? defaultAsk)(
      `Isto ${what} na conta REAL. Digite "${CONFIRMATION_WORD}" para continuar: `,
    );
    if (answer.trim() !== CONFIRMATION_WORD) {
      io.err("confirmação não recebida; nada foi feito");
      setExitCode(2);
      return false;
    }
    return true;
  }

  function show(report: SwapReport): void {
    for (const line of report.plan ?? []) {
      io.out(`  ${line.step}. ${line.text}`);
    }
    const succeeded = [SwapOutcome.Committed, SwapOutcome.Noop, SwapOutcome.Restored].includes(
      report.outcome as typeof SwapOutcome.Committed,
    );
    for (const message of report.messages) {
      if (succeeded) {
        io.out(message);
      } else {
        io.err(message);
      }
    }
    if (report.journalId !== null) {
      io.out(`diário: ${report.journalId}`);
    }
    setExitCode(succeeded ? 0 : 1);
  }

  return { io, setExitCode, context, authorize, show };
}

/**
 * Comandos de troca a quente. Regras da SPEC (3 e 4): no Keychain real, ou com CCA_USER_HOME igual à home real,
 * qualquer comando que leia ou escreva segredo exige `--live` e confirmação interativa do dono. Em laboratório
 * (backend `file` e home temporária) roda sem `--live`.
 */
export function registerSwapCommands(program: Command, deps: SwapCliDeps = {}): void {
  const runtime = createSwapRuntime(deps);
  const { io, setExitCode, context, authorize, show } = runtime;

  const vault = program.command("vault").description("Cofre próprio do cca (uma cópia por conta).");

  const registry = (paths: ReturnType<typeof resolvePaths>) => new RegistryStore(paths.registryFile);

  /** Registra a conta guardada no registro (só identidade mascarada) e avisa o dono. */
  async function registerInRegistry(
    paths: ReturnType<typeof resolvePaths>,
    swapper: HotSwapper,
    id: string,
    label: string | null,
  ): Promise<void> {
    const envelope = await swapper.vault.get(id);
    const outcome = await registerVaultAccount(registry(paths), {
      id,
      label,
      oauthAccount: envelope.oauthAccount,
    });
    io.out(
      outcome === "added"
        ? `conta ${id} registrada no registro (veja com "cca status")`
        : outcome === "updated"
          ? `conta ${id} já estava no registro; identidade atualizada`
          : `conta ${id} não foi registrada: identidade ilegível`,
    );
  }

  vault
    .command("import <id>")
    .description(
      "Copia a credencial do slot padrão para o cofre do cca. De pasta de outro dono recusa (use `vault login`).",
    )
    .requiredOption("--from <origem>", 'pasta da conta ou "slot" (slot padrão)')
    .option("--label <texto>", "nome amigável")
    .option(
      "--allow-shared-owner",
      "aceita importar de uma pasta que continuará viva em outro lugar (dois donos do mesmo token: arriscado)",
    )
    .option("--live", "confirma que é a conta real, com o dono presente")
    .action(
      async (
        id: string,
        options: { from: string; label?: string; allowSharedOwner?: boolean } & LiveFlags,
      ) => {
        const { swapper, touchesReal, paths } = context();
        const isFolder = options.from !== SourceKind.Slot;
        if (isFolder && options.allowSharedOwner !== true) {
          io.err(SHARED_OWNER_REFUSAL);
          setExitCode(1);
          return;
        }
        if (isFolder) {
          io.err(
            "ATENÇÃO: você aceitou dois donos vivos para o mesmo token de renovação. A primeira renovação de um lado invalida o outro e força novo login. Prefira `cca vault login`.",
          );
        }
        if (!(await authorize(touchesReal, options, "lê a credencial"))) {
          return;
        }
        try {
          const source = isFolder
            ? ({ kind: SourceKind.Folder, path: options.from } as const)
            : ({ kind: SourceKind.Slot } as const);
          const result = await swapper.vault.import(id, source, options.label ?? null, {
            allowSharedOwner: options.allowSharedOwner === true,
          });
          io.out(
            `conta ${result.id} guardada no cofre (hash ${result.accountHash}, origem ${result.source})`,
          );
          for (const warning of result.warnings) {
            io.out(`atenção: ${warning}`);
          }
          await registerInRegistry(paths, swapper, id, options.label ?? null);
          setExitCode(0);
        } catch (error) {
          if (error instanceof SwapRefusedError) {
            io.err(error.message);
            setExitCode(1);
            return;
          }
          throw error;
        }
      },
    );

  vault
    .command("login <id>")
    .description(
      "Faz um login novo e independente (token próprio) numa pasta temporária do cca e guarda a conta no cofre.",
    )
    .option("--label <texto>", "nome amigável")
    .option("--replace", "refaz o login de uma conta que já está no cofre")
    .option("--email <email>", "preenche o e-mail na página de login")
    .option("--sso", "login por SSO")
    .option("--live", "confirma que é o Keychain real, com o dono presente")
    .action(
      async (
        id: string,
        options: { label?: string; replace?: boolean; email?: string; sso?: boolean } & LiveFlags,
      ) => {
        const { swapper, touchesReal, paths, keychain, keychainAccount } = context();
        if (!(await authorize(touchesReal, options, "cria um login novo e guarda a credencial"))) {
          return;
        }
        const login = new VaultLogin({
          paths,
          keychain,
          keychainAccount,
          vault: swapper.vault,
          runner: deps.loginRunner ?? new NodeProcessRunner(),
          baseEnv: deps.baseEnv ?? process.env,
          ...(deps.claudeCommand === undefined ? {} : { claudeCommand: deps.claudeCommand }),
        });
        io.out(
          "vou abrir o login do claude numa pasta temporária; faça o login no navegador com a conta que deseja guardar.",
        );
        try {
          const result = await login.login(id, {
            label: options.label ?? null,
            replace: options.replace === true,
            ...(options.email === undefined ? {} : { email: options.email }),
            ...(options.sso === true ? { sso: true } : {}),
          });
          io.out(
            `conta ${result.id} guardada no cofre (hash ${result.accountHash}, login independente; pasta temporária apagada)`,
          );
          await registerInRegistry(paths, swapper, id, options.label ?? null);
          setExitCode(0);
        } catch (error) {
          if (error instanceof SwapRefusedError) {
            io.err(error.message);
            setExitCode(1);
            return;
          }
          throw error;
        }
      },
    );

  vault
    .command("list")
    .description("Lista as contas do cofre e o estado de cada uma (sem segredo).")
    .option("--json", "saída estável em JSON")
    .action(async (options: { json?: boolean }) => {
      const { swapper } = context();
      const external = await swapper.syncWithSlot();
      if (external !== null && options.json !== true) {
        io.out(external);
      }
      const state = await swapper.loadState();
      const rows = Object.entries(state.accounts).map(([id, entry]) => ({
        id,
        hash: entry.accountHash,
        state: entry.state,
        vaultCopyObsolete: entry.vaultObsolete,
        active: state.activeAccountId === id,
        source: entry.source,
      }));
      if (options.json === true) {
        io.out(JSON.stringify({ activeAccountId: state.activeAccountId, accounts: rows }, null, 2));
        return;
      }
      if (rows.length === 0) {
        io.out("o cofre está vazio");
        return;
      }
      for (const row of rows) {
        io.out(
          `${row.active ? "*" : " "} ${row.id}  hash ${row.hash}  ${row.state === "active" ? "ativa no slot" : "guardada"}${row.vaultCopyObsolete ? " (cópia do cofre é só backup)" : ""}`,
        );
      }
    });

  program
    .command("swap [id]")
    .description("Troca a conta ativa do slot padrão a quente (credencial e identidade juntas).")
    .option("--dry-run", "mostra o plano sem tocar em nada")
    .option("--undo", "desfaz a última troca (volta para a conta de saída)")
    .option("--restore <diario>", "restaura o slot a partir do backup de uma troca (uso manual)")
    .option(
      "--recent-window-ms <ms>",
      "janela (ms) de escrita recente no slot que bloqueia a troca; 0 desliga",
    )
    .option("--live", "confirma que é a conta real, com o dono presente")
    .action(
      async (
        id: string | undefined,
        options: { dryRun?: boolean; undo?: boolean; restore?: string; recentWindowMs?: string } & LiveFlags,
      ) => {
        const { swapper, touchesReal } = context(
          options.recentWindowMs === undefined ? undefined : Number(options.recentWindowMs),
        );
        if (options.undo === true) {
          if (!(await authorize(touchesReal, options, "troca a conta ativa"))) {
            return;
          }
          show(await swapper.undo());
          return;
        }
        if (options.restore !== undefined) {
          if (!(await authorize(touchesReal, options, "restaura a credencial"))) {
            return;
          }
          show(await swapper.restore(options.restore));
          return;
        }
        if (id === undefined) {
          io.err("informe a conta de destino: cca swap <id> [--dry-run]");
          setExitCode(2);
          return;
        }
        if (options.dryRun === true) {
          show(await swapper.plan(id));
          return;
        }
        if (!(await authorize(touchesReal, options, "troca a conta ativa"))) {
          return;
        }
        show(await swapper.swap(id));
      },
    );

  program
    .command("swap-log")
    .description("Mostra o diário das trocas (sem segredo).")
    .option("--json", "saída estável em JSON")
    .action(async (options: { json?: boolean }) => {
      const { swapper } = context();
      const records = await swapper.listJournal();
      if (options.json === true) {
        io.out(JSON.stringify(records, null, 2));
        return;
      }
      for (const record of records) {
        io.out(
          `${record.id}  ${record.kind}  ${record.from ?? "-"} -> ${record.to ?? "-"}  ${record.outcome}${record.reason === null ? "" : `  (${record.reason})`}`,
        );
      }
    });
}
